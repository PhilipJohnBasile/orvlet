# Headless server, run API, sidecars, routines and runners

## Goal

Run the Orvlet agent without the desktop app: a long-running `orvlet serve` process that other
programs, a browser dashboard, a terminal client, sidecar processes and scheduled routines drive
through an authenticated local API; a non-interactive `orvlet agent run` for scripts and CI; and
user-owned **runners** (SSH hosts where Orvlet is installed) that run agents with their own model
configuration, including moving a local task to a runner. Nothing here contacts a hosted service,
and nothing listens on a network interface other than loopback.

References: OpenCode `opencode serve` / `attach` and its HTTP API; Osaurus `POST /agents/{id}/run`;
Warp `oz agent run`; Antigravity sidecars and the `agentapi` CLI; Pi SDK embedding; Claude device
registry, routines and self-hosted runners; Codex remote environments; Open WebUI roles. Orvlet
implements the behavior from those public descriptions; no third-party code is copied.

## Ownership

- **One agent loop.** Every run is an ACP session (`specs/acp.md`) served by an `orvlet acp`
  child process, locally or on a runner over SSH. Turns, tools, CommandInbox admission, persistence,
  stale-run defenses, the command sandbox and tool permissions stay in that runtime. `orvlet serve`,
  `orvlet agent run`, `orvlet attach` and the SDK are ACP or API *clients*; none of them approves a
  tool call on its own.
- **`orvlet serve` owns its runs** (`apps/orvlet-cli/packages/cli/src/serve/`): the run table, each
  run's event log, queued messages and pending approvals live in the serve process only
  (`ServeRunManager`, the single owner). The HTTP API, the Unix-socket JSON-RPC API, the dashboard,
  sidecars and routines all call the same `ServeApi` dispatcher, so authorization and state changes
  have one path. Sessions themselves are stored by the ACP child in the user's session store, like
  any CLI session of that folder, and appear in Orvlet's task list.
- **Device runs get no memory tools.** Every run `ServeRunManager` starts launches its `orvlet acp`
  child with `ORVLET_DISABLE_MEMORY_TOOLS=1`, which puts `MemoryRecall`, `MemoryReflect`,
  `MemoryRetain` and `MemoryEdit` on the session's tool denylist for every prompt profile. The run
  still sees the project's memory index in its context
  (`specs/memory-review-corrections.md`, "Shared access").
- **The device registry file is written by one module** (`serve/devices-store.ts`) under an exclusive
  lock file; the serve process reads it (cached by modification time) and never keeps a second copy
  of the truth.
- **Runners never receive local credentials.** A runner is reached with the system `ssh` client. The
  runner's own `~/.orvlet` provider configuration and credential store answer model requests there.
  Orvlet sends no API key, token, credential reference or provider file to a runner, disables agent
  and port forwarding for the connection, and sends no environment variables except those an
  environment profile names explicitly (below).

## `orvlet serve`

```text
orvlet serve [--port <n>] [--host 127.0.0.1|::1] [--workspace <dir>]... [--socket <path> | --no-socket]
             [--max-runs <n>]
```

- Binds `127.0.0.1` by default (port 4747). `--host` accepts only a loopback address (`127.0.0.1`,
  `::1`, `localhost`); any other address, including `0.0.0.0` and `::`, is refused. To reach a
  server from another machine, use an SSH tunnel (`ssh -L 4747:127.0.0.1:4747 host`); there is no
  TLS listener and no relay.
- `--workspace` (repeatable) lists the folders in which runs may start; a run's `cwd` must be one of
  them or inside one (resolved with `realpath`). The default is the folder `serve` was started in.
- State folder `~/.orvlet/cli/serve/` (mode 0700): `devices.json` (0600), `signing.key` (0600,
  32 random bytes), `owner.token` (0600), `serve.json` (configuration, written by the user),
  `server.json` (0600, `{ pid, url, socket, startedAt }` while running, removed on exit) and the
  socket `serve.sock` (0600) unless `--socket`/`--no-socket` says otherwise. When that path is longer
  than a macOS socket path may be (103 bytes), the socket is `<temporary folder>/orvlet-serve-<uid>/
  <hash of the state folder>.sock` in a 0700 folder that must belong to this user.
- At most `--max-runs` (default 4) runs have a live ACP process at once; more are refused with 429.
  A start reserves its slot before it does anything asynchronous, so parallel starts cannot exceed it.
- The socket path is claimed safely: its folder must be a real folder of this user that other users
  cannot write to; an existing path is replaced only when it is a stale socket of this user (nothing
  answers on it); a file, folder, link, another user's socket or a socket a live server answers on is
  refused and left untouched. The socket is bound inside a new private (0700) folder next to the
  final path, set to mode 0600 and then hard-linked to the final path, which fails if anything is
  there (two servers starting at once cannot replace each other's socket); the staging name is then
  removed. If any step fails the listener is closed. The process umask is never changed.
- At most 64 event streams are open at once (429 beyond). A client that stops reading and lets more
  than 1 MiB of events pile up is disconnected; it reconnects with `after=<last seq>`.
- A malformed percent-escape in a path is a 400.
- Agent tools never read or change the server's folder or the credential store
  (`specs/tool-approvals.md`, "Orvlet's private state"), so a run cannot obtain the owner token.
- **Sandbox decision.** Runs of `orvlet serve` use the project's command sandbox settings, like any
  task; the server does not force the sandbox on. Forcing it would need a permission profile that
  narrows the project (the built-in `read-only` profile stops every shell write in the project,
  and `workspace` also approves sandboxed commands, which widens and needs a confirmation nobody can
  give headless). The owner token is protected without the sandbox by the deny above, which checks
  the raw command line and fails closed; with the sandbox on, Seatbelt also blocks every private
  path. To run a server's tasks sandboxed, give them an environment profile with a user permission
  profile (for example workspace write, network off, automatic approval off).
- SIGINT/SIGTERM close every run (ACP `session/close`, which records the cancelled turn), stop
  sidecars and remove `server.json` and the socket. Every child runs behind the parent-death
  watchdog (`specs/process-lifecycle.md`), so a killed server leaves no ACP process or sidecar.

### Authentication, roles and signed run grants

- Every API request carries `Authorization: Bearer <token>` (HTTP) or an `auth` call first (socket).
  Tokens are `orvs1.<deviceId>.<secret>` (32 random bytes, base64url). `devices.json` stores only
  the SHA-256 of each secret, the device name, role, creation time and revocation state; comparison
  is constant-time. A valid token always authenticates. Failures are counted per source (the TCP
  peer address, or the socket as a whole, so reconnecting does not reset it); after ten failures in
  a minute, further failures from that source get 429 for a minute. The failure table holds at most
  10,000 sources (the oldest is dropped) and is swept at most once a second, so a flood of bad tokens
  cannot block the server.
- **Owner device.** The first start creates an `admin` device named "Owner" and writes its token to
  `owner.token` (0600), so local clients of the same macOS user (`orvlet attach`, `orvlet api`) can
  authenticate. Other devices are paired with `orvlet serve devices add --name <n> --role <role>`,
  which prints the token once.
- **Roles** (`view` < `start` < `admin`):
  - `view`: list agents, runs, events, approvals, sidecars and sidecar logs; subscribe to events.
  - `start`: also start runs; message, cancel, close and answer approvals of runs it holds a grant for.
  - `admin`: also obtain a grant for any run, and restart or stop sidecars.
  Devices are managed only from the CLI (`orvlet serve devices list|add|revoke|rotate-key`), never
  from the API.
- **Users, groups and permissions.** A device may be linked to a local user (`admin`, `user` or
  `pending`) whose groups grant feature permissions and workspace, agent and mode resources, stored in
  `access.db` (SQLite) next to `devices.json`. A linked device needs both its role and its user's
  permissions; unlinked devices keep their role alone (`specs/serve-access-control.md`).
- **Signed run grants.** Starting a run returns a grant: `base64url(payload).base64url(HMAC-SHA256
  (signing.key, payload))` with payload `{ v: 1, runId, deviceId, issuedAt }`. Every call that
  changes a run (message, approval, cancel, close) needs the device token **and** a grant
  (the `X-Orvlet-Run-Grant` header over HTTP, where a `grant` in the body or query is ignored; the
  `grant` parameter on the socket) whose signature verifies, whose `runId` is that
  run and whose `deviceId` is the calling device. A grant is useless with another device's token;
  revoking a device voids its grants; `rotate-key` voids every grant. An admin may request a grant
  for any run (`POST /v1/runs/{id}/grant`), which is recorded in the run's events.

### HTTP API

- Checks before authentication: the `Host` header must be a loopback name or address with the
  server's port (DNS rebinding); a request with an `Origin` header must come from the server's own
  origin, otherwise 403. There are no CORS headers, so another site cannot read responses. Bodies
  are JSON, at most 1 MiB. Tokens never appear in URLs.
- Routes (all under `/v1`, JSON):

  | Route | Role | Result |
  | --- | --- | --- |
  | `GET /health` | none | `{ ok, version }` |
  | `GET /openapi.json` | none | The OpenAPI 3.1 description of this table |
  | `GET /agents` | view | Built-in main-agent profiles and `custom:<name>` files (`specs/agent-profiles.md`) |
  | `POST /agents/{agentId}/run` | start | `{ prompt, cwd?, mode?, environment?, sessionId? }` → 201 `{ run, grant }` |
  | `GET /runs`, `GET /runs/{id}` | view | Run summaries (status, agent, cwd, sessionId, owner device, pending approvals) |
  | `GET /runs/{id}/events?after=<seq>` | view | Events after `seq`; with `Accept: text/event-stream`, a live SSE stream |
  | `POST /runs/{id}/messages` | start + grant | `{ text }` → 202; delivered after the running turn ends, in order |
  | `POST /runs/{id}/approvals/{approvalId}` | start + grant | `{ optionId }` → the ACP answer |
  | `POST /runs/{id}/cancel` | start + grant | Cancels the running turn |
  | `DELETE /runs/{id}` | start + grant | Closes the session and ends its ACP process |
  | `POST /runs/{id}/grant` | admin | A grant for the calling admin device |
  | `GET /dot` | view | The bot of this machine and its research schedule (below) |
  | `GET /sidecars`, `GET /sidecars/{name}/logs` | view | Status and the last 500 log lines |
  | `POST /sidecars/{name}/restart` | admin | Restarts a sidecar |
  | `GET /workflows/runs`, `GET /workflows/runs/{id}` | view | Durable server workflow runs for the owner-bound workspace (`specs/server-workflows.md`) |
  | `POST /workflows/runs` | start | `{ workflow, idempotencyKey }` → 201 durable workflow run |
  | `POST /workflows/runs/{id}/resume`, `POST /workflows/runs/{id}/cancel` | start | Resume a due sleeping run or cancel an active run |
  | `POST /workflows/signals` | start | `{ channel, signalKey, payload }` → deliver or buffer a deduplicated signal |
  | `GET /workflows/questions`, `POST /workflows/runs/{id}/questions/{questionId}/answer` | view / start | List waiting human questions or submit an exact answer |
  | `GET /workflows/hooks` | view | List activated workflow webhooks in this workspace |
  | `GET /workflows/kv/{ns}`, `GET\|PUT\|DELETE /workflows/kv/{ns}/{name}` | view / start | Inspect, set, or delete workspace-scoped durable workflow KV entries |

- `agentId` is `default`, `reviewer`, `planner`, `orchestrator`, `dot`, `dot-research` (below, "The
  bot on an always-on host") or `custom:<name>`; it is passed to
  the ACP session as `_meta.orvlet.agentProfile` and resolved there exactly like the composer's
  profile choice (unknown id → the run fails with the runtime's message). `mode` is `build` (default),
  `edit` or `plan`; Full access is never selectable through the server. `sessionId` resumes a stored
  session of that folder (ACP `session/resume`).
- Run status: `starting` → `running` ⇄ `idle` → `closed`, or `failed`. Events are numbered from 1 and
  kept (at most 5,000 per run): `status`, `user_message`, `agent_message_chunk`,
  `agent_thought_chunk`, `tool_call`, `tool_call_update`, `plan`, `approval_requested`,
  `approval_resolved`, `turn_end` (`stopReason`), `setup_output`, `grant_issued` and `error`.
- Approvals: each ACP `session/request_permission` becomes a pending approval with the options the
  runtime offered (never Full access). It stays pending until a client answers, the run is
  cancelled, or the ACP permission timeout denies it. Nothing is answered automatically.

### Web dashboard

`GET /` serves a small page (`/dashboard.js`, `/dashboard.css`, no third-party code, no remote
resources) with `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self';
connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`.
The page itself contains no data. The user pastes a device token, which the page keeps in
`sessionStorage` for that tab only; it then lists runs, shows a run's live events, starts runs
(with the start role), sends messages and answers approvals using the same API.

The page also has a Server panel (admin panel): the server version and address, the bot's state
(`GET /v1/dot`), every sidecar with status, pid, restart count, restart policy and last exit, a Logs
button (the last 500 lines) and a Restart button that works only for an `admin` device. A run's
panel has a Close run button. The panel is read-only for roles below the one a route needs: a
refusal is shown as the server's message, never hidden. It adds no route; device and user
management stay CLI-only. All values are rendered with `textContent`.

### Unix-socket JSON-RPC

The socket speaks JSON-RPC 2.0, one JSON object per line. The first call must be
`auth { token }`; everything else before it fails with `-32001`. Methods mirror the HTTP routes:
`agents.list`, `runs.start`, `runs.list`, `runs.get`, `runs.events`, `runs.send`, `runs.approve`,
`runs.cancel`, `runs.close`, `runs.grant`, `runs.subscribe` (then `run.event` notifications),
`dot.status`, `sidecars.list`, `sidecars.logs`, `sidecars.restart`. Errors: `-32700` parse, `-32600` invalid
request, `-32601` unknown method, `-32602` invalid params, `-32001` unauthenticated, `-32003`
forbidden (role or grant), `-32004` not found, `-32029` too many runs.

`orvlet api <method> [<json params>] [--socket <path>]` calls one method over the socket with
`ORVLET_SERVE_TOKEN` (or `owner.token`) and prints the JSON result; `runs.subscribe` prints one
event per line until the run closes.

### `orvlet attach`

```text
orvlet attach [<run-id>] [--url <http://127.0.0.1:4747>] [--token-file <path>]
orvlet attach --new [--agent <id>] [--cwd <dir>] <prompt>
```

A terminal client over the HTTP API (so it also works through an SSH tunnel). Without a run id it
lists runs. Attached, it prints the run's events as they arrive, sends each line typed as a message,
and answers a pending approval with `/allow <n>` (the option numbered in the prompt) or `/deny`;
`/cancel` cancels the turn and `/quit` detaches without closing the run. Runs started with `--new`
use the returned grant; attaching to another device's run needs an admin token.

## Background service (row 3173)

```text
orvlet service install [--port <n>] [--workspace <dir>]... [--host <address> --lan]
orvlet service status | restart | uninstall
orvlet service protect [--status | --remove | --dry-run] [--oom-score-adjust <n>]
```

`install` writes a per-user launchd agent (`~/Library/LaunchAgents/com.orvlet.serve.plist`, macOS) or systemd user unit
(`~/.config/systemd/user/orvlet-serve.service`, Linux) that runs `orvlet service run`, which loads `~/.orvlet/service.env`
and starts the GUI-less Local Host with the same arguments. The service keeps running after login and restarts after a failure.
Windows is unsupported. Installation resolves every workspace against the installing command's working directory and persists absolute paths. Omitting `--workspace` persists that installation-time directory explicitly. A later service manager working directory never changes the selected workspace allowlist.

- **Phone listener.** The service composes the existing Local Host with the shared remote-control listener,
  controller, pairing and allowlist. It serves the unchanged HTTPS phone page. Loopback is the default;
  `--host <address> --lan` explicitly selects a local LAN or Tailscale interface and prints a warning.
  Wildcards, public addresses and a non-loopback address without opt-in are refused before installation.
  No tunnel or Tailscale Serve mapping is started. Plain `orvlet serve` retains its existing API behavior.
- **`service.env`.** `KEY=value` lines (`#` comments, optional quotes and `export`). It is created empty with mode 0600 on
  install and never overwritten, so it survives reinstall. `PATH`, `HOME`, `USER`, `LOGNAME` and `SHELL` are protected:
  they keep the values the service was installed with, and the service log says which keys were ignored.
- **`status`** prints `running`, `stopped` or `not installed`, the unit path, the log path (`~/.orvlet/cli/serve/service.log`)
  and a named problem with a recovery line: `service-stopped` (installed, not running), `restart-pending` (the unit or
  `service.env` changed after the process started) or `linger-disabled` (Linux: user services stop at logout; run
  `loginctl enable-linger $USER`). The exit code is 0 only when healthy.
- **`uninstall`** unloads the service and removes only the unit file. Tasks, settings, `service.env`, the log and every
  credential stay.
- Testing seams: `ORVLET_SERVICE_LABEL` and `ORVLET_SERVICE_UNIT_DIR` change the label and the folder of the unit file.

## Sidecars

Configured in `serve.json` (`sidecars`, at most 16):

```json
{ "version": 1,
  "sidecars": [{ "name": "watcher", "command": "/usr/bin/env", "args": ["node", "watch.mjs"],
                 "cwd": "/Users/me/project", "env": { "LEVEL": "info" },
                 "restart": "on-failure", "maxRestarts": 5, "role": "start" }] }
```

- The server starts every sidecar when it starts, in its own process group behind the parent-death
  watchdog, and stops the group (SIGTERM, then SIGKILL after 3 s) on shutdown.
- `restart`: `on-failure` (default; a non-zero exit or a signal), `always` or `never`. Restarts back
  off 1, 2, 4 … 30 s; after `maxRestarts` (default 5) consecutive failures the sidecar is `failed`.
  A sidecar that ran for 60 s resets the count.
- stdout and stderr are kept as the last 500 lines (`GET /v1/sidecars/{name}/logs`).
- A sidecar receives `ORVLET_SERVE_URL`, `ORVLET_SERVE_SOCKET` and `ORVLET_SERVE_TOKEN`: a token of an
  in-memory device named `sidecar:<name>` with the configured `role` (`view` or `start`, never
  `admin`), valid only while the server runs. With it the sidecar creates runs and posts messages
  into them (`orvlet api runs.start …`, `orvlet api runs.send …`) under the same authorization.

## Routines

`serve.json` `routines` (at most 32) start runs on a schedule while the server runs:

```json
{ "name": "nightly-review", "schedule": { "cron": "0 3 * * 1-5" }, "agent": "reviewer",
  "cwd": "/Users/me/project", "prompt": "Review yesterday's commits.", "mode": "plan" }
```

- `schedule` is `{ "cron": "<minute hour day month weekday>" }` (numbers, `*`, lists, ranges and
  steps; local time) or `{ "everyMinutes": n }` (1–10,080).
- A routine never overlaps itself: a due routine whose previous run is still `running` is skipped and
  the skip is logged. Missed times while the server was not running are not caught up.
- The run's owner is the in-memory device `routine:<name>` (role `start`); an admin obtains a grant
  to answer its approvals. On a runner, `orvlet serve` with routines is a user-owned scheduled
  agent: it uses the runner's own models and never the desktop's credentials.

## The bot on an always-on host

The user's bot (`specs/dots.md`) can keep working on a machine the user keeps on, such as a Mac mini
or a Linux server, through `orvlet serve` on that machine. Nothing is hosted: the machine is the
user's own, it reads its own `~/.orvlet/cli/dot.json` and uses its own provider configuration, and no
bot file, credential or provider setting is copied to it by Orvlet. The user sets the bot up there
(for a Mac that also runs the desktop app, Settings → Bot writes the same file; elsewhere the user
copies the file).

- **Talk to it.** `GET /v1/agents` lists `dot` (with the bot's name) while that machine's bot file is
  set up, readable and on. `POST /v1/agents/dot/run` starts a run with the `dot` profile, resolved by
  the run's ACP runtime from that file exactly as for a desktop task (`specs/dots.md`, "Profiles"); a
  missing, unreadable or turned-off bot fails the run with the runtime's refusal. `dot-research`
  (read-only) is accepted as well. A device linked to a plain user (`specs/serve-access-control.md`)
  may start either only with an explicit `agent:dot` or `agent:dot-research` permission, because the
  bot carries its owner's goals and preferences; such a device also sees `dot` in the agent list only
  with that permission. Unlinked devices and administrators keep their role.
- **Its own schedule.** With `"dot": { "research": true }` in `serve.json` (off by default, so a
  server started on the Mac that also runs the desktop app does not run research a second time), the
  server runs the bot's proactive research on the bot's own schedule: every `research.intervalHours`
  hours. The server reads the bot file at every check (every 30 seconds, and once at start), so a new
  interval, Pause, research off or the bot turned off takes effect without a restart.
  - Each run: agent `dot-research` (read-only by construction, `specs/dots.md`, "Read-only
    enforcement"), mode `build`, the fixed research prompt (`buildDotResearchPrompt`), in the bot's
    research workspace on that machine, `<data root>/.orvlet/dot/research` (`ORVLET_DATA_BASE_DIR`,
    else `HOME`; created with mode 0700 when missing). That folder is the only folder outside
    `--workspace` a run may use, and only a run of this schedule. The owner is the in-memory device
    `dot:research` (role `start`, like a routine's device), and the run is started without the
    automation management tools.
  - State: `dot-research.json` in the server folder (0600), written by the server only:
    `{ version: 1, anchorAt, lastRunAt?, lastRunId? }`. `anchorAt` is when the server first found
    research on; the first run is one interval after it. A run is due when
    `now ≥ (lastRunAt ?? anchorAt) + intervalHours`. Times missed while the server was stopped or the
    machine slept are not run one by one: one run starts at the next check and the next one is an
    interval later. A state file that exists but cannot be read or validated is never overwritten and
    holds research ("The bot's schedule file cannot be read: …") until the user fixes or removes it.
  - Stale runs stop: before every start the server reads the bot file again. When it is missing,
    unreadable, off, paused or research is off, nothing starts; the reason (the same English refusal
    as the desktop's, `dotResearchBlockReason`) is logged once per change and shown by `GET /v1/dot`.
    The runtime refuses the `dot-research` profile in the same cases, so a run that starts across a
    change still fails closed.
  - Never overlaps: a due run while the previous research run is starting or running is skipped and
    logged, and the next is an interval later. A run that fails to start is logged and retried at the
    next interval, not at once.
  - Approvals: as for a routine. A read-only call that needs approval waits in the run until an admin
    obtains a grant (`POST /v1/runs/{id}/grant`) and answers it, or the ACP permission timeout denies it.
- **Status.** `GET /v1/dot` (socket `dot.status`; role `view` and, for a linked user, `agents.view`)
  returns `{ dot, schedule }`: the bot's name, whether it is on or paused and its research settings
  (on, interval, web), or `null` with the file's error; and whether this server runs the schedule,
  `anchorAt`, `lastRunAt`, `nextRunAt`, `lastRunId` and the reason research is held. It never returns
  goals, standards, preferences or the prompt.
- On the desktop, research keeps running through its own automation while Orvlet is open
  (`specs/dots.md`, "Proactive research"). The two schedules are independent: turning on
  `dot.research` on a server that shares the bot file with a desktop app that also has research on
  runs research twice, which is why the setting is per server and off by default.

## `orvlet agent run`

```text
orvlet agent run (--prompt <text> | --spec <workflow.yaml|.json>) [--agent <id>] [--mode build|edit|plan]
                 [--cwd <dir>] [--environment <name>] [--runner <name>] [--mcp <json>]...
                 [--approvals deny|ask] [--json]
```

- Runs the prompt, or the spec's steps one after another in one session, through a local
  `orvlet acp` process (or the runner's, with `--runner`), prints the agent's text (or, with
  `--json`, one event per line) and exits 0 when every turn ended normally, 1 when a turn failed,
  was cancelled or hit a limit, 2 for usage or configuration errors.
- Approvals: `deny` (default) answers every permission request with the runtime's deny option;
  `ask` asks on the terminal (only when stdin is a TTY). There is no approve-all option.
- `--mcp` adds one MCP server (ACP `McpServer` JSON) to that session only (`specs/acp.md`).
- Workflow spec (YAML or JSON, validated before anything starts):

  ```yaml
  version: 1
  name: triage
  cwd: .                 # relative to the spec file
  agent: reviewer        # optional main-agent profile
  mode: plan             # optional, build | edit | plan
  environment: ci        # optional environment profile
  runner: build-box      # optional runner
  mcpServers: []         # optional ACP McpServer objects
  steps:
    - prompt: Summarize the failing tests.
    - prompt: Propose a fix.
      mode: plan
  ```

## Environment profiles

`~/.orvlet/cli/environments.json` (written by `orvlet environment add|remove`, read by every command
here): `{ "version": 1, "environments": { "<name>": { "runner"?, "setup"?, "env"?,
"permissionProfile"? } } }`.

- `setup`: a shell script run with `/bin/sh -c` in the run's folder (on the runner for a runner
  run) before the session starts, with a 10-minute limit; its output is a `setup_output` event and a
  non-zero exit fails the run before any model request.
- `env`: variables added to the `orvlet acp` process (and so to the agent's commands). Names must
  match `[A-Z_][A-Z0-9_]*` and must not be `PATH`, `HOME`, `SHELL`, `USER` or start with `ORVLET_`
  or `SSH_`. These are the only variables sent to a runner.
- `permissionProfile`: a permission profile id (`specs/permission-profiles.md`) the session starts
  with, passed as `_meta.orvlet.permissionProfile` and resolved by the runtime on the machine that
  runs the agent. It sets the command sandbox mode and network (off, allowlist or on) for the run. A
  profile that would widen the project's settings is refused there, because no one confirmed it.
- `runner`: runs of this environment go to that runner unless the command names another.

## Runners

`~/.orvlet/cli/runners.json`, written by `orvlet runner add|remove`:

```json
{ "version": 1, "runners": { "build-box": { "host": "build.example", "port": 22, "user": "me",
  "identityFile": "~/.ssh/id_ed25519", "knownHostsFile": null, "orvletCommand": "orvlet",
  "workspaceRoot": "~/orvlet-runs" } } }
```

- Connection: `ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ForwardAgent=no
  -o ClearAllForwardings=yes -o ForwardX11=no -o PermitLocalCommand=no [-p port] [-i identityFile]
  [-o UserKnownHostsFile=<file>] user@host -- <orvletCommand> acp`. The host key must already be
  known (to OpenSSH or in `knownHostsFile`); Orvlet never accepts an unknown key silently. Arguments
  are quoted for the remote POSIX shell. The `ssh` process gets only `PATH`, `HOME`, `USER`,
  `LOGNAME`, `TMPDIR` and `SSH_AUTH_SOCK` (no locale or other variables), so no `SendEnv` in the
  user's ssh configuration can send anything.
- `orvlet runner check <name>` runs `<orvletCommand> --version` there and reports the result.
- `orvlet agent run --runner <name>` runs the session on the runner; `cwd` is a path on the runner.
- **Handoff.** `orvlet runner handoff <name> --session <id> [--cwd <local dir>]` moves a local task:
  1. The local transcript is read through a local `orvlet acp` `session/load` (the stored session
     must belong to that folder; remote-identity sessions are refused).
  2. The folder's Git-tracked and untracked, non-ignored files (`git ls-files -co --exclude-standard`)
     are copied with `tar --no-recursion` (file entries only) over the same SSH options into
     `<workspaceRoot>/<folder name>-<first 8 of session id>` on the runner. A folder entry (a nested
     repository, which Git lists as `nested/`) is left out with everything in it, its `.git` folder
     included. Files that may contain secrets (`specs/tool-approvals.md`: `.env`, keys, credential
     files…) are left out unless the user passes `--include-secret-files`; the command names what it
     left out. Symbolic links are copied as links. A folder that is not a Git repository is refused.
     The file rule (`listGitVisibleFiles`, `selectHandoffFiles` in `@orvlet/shared/node`) is the one
     the desktop's Move to runner uses (`specs/cloud-runner-sessions.md`).
  3. A new runner session starts there with the transcript (user and agent text, at most 200,000
     characters, oldest cut first) as context and continues the task.
  4. `~/.orvlet/cli/runner-sessions.json` records `{ runner, remoteSessionId, remoteCwd,
     workspaceIdentity, fromSessionId, createdAt }`. `workspaceIdentity` is the remote identity
     `remote:ssh:<host>:<port>:<user>:<path>` (`buildRemoteWorkspaceIdentity`), never the local
     path, so the moved task is never merged with a local folder of the same path.
  `orvlet runner attach <name> <remoteSessionId>` reopens it with `session/load` (the transcript is
  replayed) using the recorded runner and folder.

## Node SDK

`sdk/node` (`@orvlet/sdk`, Apache-2.0, no runtime dependencies, Node 20+):

- `OrvletAcpClient` starts `orvlet acp` (or a runner command; without one, the agent found by
  "Agent discovery" under "Node SDK distribution") in its own process group behind the
  parent-death watchdog (`specs/process-lifecycle.md`) on macOS and Linux, so the agent ends if
  the program dies. On Windows (not a supported Orvlet platform) it starts the agent directly: there
  is no parent-death cleanup, and a `.cmd` shim such as an npm-installed `orvlet.cmd` must be given
  as a resolved `node` plus script path (or run through a shell by the caller), because Node does not
  start `.cmd` files without a shell, and exposes `initialize`,
  `newSession({ cwd, agentProfile?, permissionProfile? })`, `prompt` (text or ACP content blocks:
  text, base64 images and text resources; streamed updates to a callback plus the stop reason),
  `cancel`, `setMode`, `listSessions`, `loadSession` (the replayed transcript goes to an optional
  update callback), `resumeSession` (no replay), `close`, with an approval handler that must return an
  option id or deny (no approve-all).
- `OrvletEmbedHost` puts the agent conversation in a user-owned web page under a host-written
  policy ([embedded-chat-ui.md](embedded-chat-ui.md)).
- `OrvletServeClient` calls the HTTP API with a token: `health`, `agents`, `startRun`, `runs`,
  `run`, `events` (async iterator over SSE), `send`, `approve`, `cancel`, `close`.
- Tests run the real CLI bundle against a scripted model in an isolated home. `pnpm typecheck`
  type-checks the SDK too.

### Node SDK distribution

- The distributable artifact is the `npm pack` tarball of `sdk/node`. `prepack` compiles `src/` to
  `dist/`; the tarball holds exactly `package.json`, `README.md`, `LICENSE`, `NOTICE.md` and the
  compiled `dist/*.js` and `dist/*.d.ts`. `LICENSE` and `NOTICE.md` are byte-identical copies of the
  repository's files (Apache-2.0 section 4 requires both with every copy).
- The package has no runtime dependencies, so a Node 20+ project installs the tarball offline,
  imports `@orvlet/sdk` by name and type-checks against the shipped declarations. The SDK does not
  bundle the agent; it runs an agent that is already on the machine (below).
- `package.json` carries `publishConfig.access: "public"`, so a scoped publish needs no flag. The
  packed README links only to absolute `https:` URLs or anchors: the repository is not public, so a
  relative link into the source tree would be broken on the registry page. It names specifications
  and examples as source-tree paths in plain text instead.
- **Agent discovery.** `OrvletAcpClient.start` without `command` (and the exported
  `resolveOrvletCommand(env)`) chooses the agent in this order, using only asynchronous file checks
  and never the working directory:
  1. `ORVLET_CLI`: a path to `orvlet.cjs`/`.js` (run with the embedding program's Node,
     `process.execPath`) or to an executable.
  2. An executable file named `orvlet` in a directory of the `PATH` of the environment the agent
     starts with (relative `PATH` entries are skipped).
  3. On macOS, the agent bundled with an installed Orvlet desktop app: `/Applications/Orvlet.app`,
     then `$HOME/Applications/Orvlet.app` (HOME from that environment). The command is the app's own
     Electron helper (`Contents/Frameworks/Orvlet Helper.app/Contents/MacOS/Orvlet Helper`) running
     `Contents/Resources/orvlet/orvlet.cjs` with `ELECTRON_RUN_AS_NODE=1` added to the agent's
     environment: exactly how the desktop runs its own agent, so the Node version is the one the
     agent was built for, whatever Node the embedding program uses. The helper starts no window,
     Dock icon or Chromium process. Both files must exist; a partial bundle is skipped.
  4. Otherwise `orvlet`, which fails to start with the generic "The agent process could not start."
  The resolved `source` (`ORVLET_CLI`, `PATH`, `desktop-app` or `default`) is reported by
  `resolveOrvletCommand`; the agent still uses the providers, models and approvals configured on
  the machine (or in the `HOME` of the environment passed). An explicit `command` is never changed.
- `sdk/node/test/package-install.test.ts` packs, dry-runs the publish, installs the tarball into a
  separate project and embeds the real `orvlet acp` from it, with npm's cache and configuration
  isolated and its registry set to an unreachable loopback address, so the check never downloads or
  publishes anything.
- `sdk/node/test/registry-install.test.ts` checks the registry path a third-party project takes.
  By default it publishes to a **fixture registry** on 127.0.0.1 (a minimal npm registry protocol
  implementation in the test, labelled as a fixture; it is not npmjs.com and proves nothing about
  the real registry): `npm publish` with an isolated configuration and a fixture token, the
  registry checks the uploaded tarball against the manifest's `sha512` integrity and records the
  requested access, `npm view` reports the version, and a fresh project runs `npm install
  @orvlet/sdk` by name (its lockfile resolves the package to the registry tarball with that
  integrity, and nothing else is installed). The installed package then embeds the agent with no
  `command`: once through `ORVLET_CLI` set to the built CLI bundle and, when an Orvlet desktop app
  is installed, once through desktop-app discovery with neither `ORVLET_CLI` nor an `orvlet` on
  `PATH`, each against a scripted model on 127.0.0.1 in an isolated HOME.
  `sdk/node/test/agent-discovery.test.ts` covers the discovery order itself with temporary files.
  With `ORVLET_SDK_REGISTRY=<registry URL>` (and optionally `ORVLET_SDK_VERSION`) the test skips
  the fixture and installs the published package from that registry instead: the owner's check
  after a real publication. It downloads only `@orvlet/sdk` from that registry and publishes nothing.
- Publishing to the npm registry is an owner release action, not part of any test or build:
  `npm login` with the owner's account for the `@orvlet` scope (unclaimed on npmjs.com on
  2026-10-14: no user or organization of that name), then `npm publish` in `sdk/node`. Until that
  happens the SDK is installed from a tarball or a checkout.

## Verification

- `tests/headless-server.test.ts`: real `orvlet serve` from the built bundle, real `orvlet acp`
  children, scripted model on 127.0.0.1, isolated HOME: health/OpenAPI, Host and Origin refusals,
  401 without or with a wrong token and the lockout, `view` cannot start, start a run, stream
  events, a Write approval answered through the API, a message queued and delivered, grants from
  another device refused, admin grant, cancel and close, the dashboard's CSP.
- `tests/headless-server-dashboard-browser.test.ts`: headless Chromium against the real dashboard
  and isolated scripted server: connect with a start-role device, start and follow a run, select the
  runtime's one-time approval, send a follow-up, keep the token and run grant in tab-only
  `sessionStorage`, render model markup as text, and make no request outside the server origin.
- `tests/headless-server-dashboard-admin-browser.test.ts`: the same headless browser against a server with a
  real sidecar: the Server panel lists it, shows its logs, an admin device restarts it (restart count rises),
  a start-role device is shown the server's refusal, and Close run ends a run.
- `tests/headless-server-attach-pty.test.ts`: a real PTY runs `orvlet attach --new`, selects only an
  approval option displayed by the runtime, follows a streamed response, sends a follow-up, and
  verifies `/quit` detaches without closing the server-owned run.
- `tests/headless-server-socket.test.ts`: the JSON-RPC socket (auth first, subscribe), `orvlet api`,
  a sidecar that starts a run and posts into it, restart after a crash, logs, and a routine firing.
- `tests/headless-agent-run.test.ts`: `orvlet agent run` with a prompt and with a YAML spec, deny by
  default, environment setup and env, agent profile, `orvlet attach` against a server.
- `tests/serve-units.test.ts`: grants, token hashing, cron matching, config validation, Host/Origin.
- `tests/serve-dot-schedule.test.ts`: the bot's schedule with a fixed clock: off by default, the
  first run one interval after the anchor, a `dot-research` run in the research workspace (created
  0700) owned by `dot:research`, every hold (paused, research off, bot off, no file, unreadable file)
  logged once and lifted at the next check, a bot paused between the check and the start never
  starts, a new interval applies without a restart, missed intervals run once, a busy run is skipped,
  a failed start waits an interval, an unreadable state file is never overwritten, the state survives
  a restart, and a plain linked user needs `agent:dot`.
- `tests/headless-server-dot.test.ts`: real `orvlet serve` from the built bundle, real `orvlet acp`
  children, scripted model on 127.0.0.1, isolated HOME: the bot's overdue schedule starts a
  `dot-research` run in the research workspace; Write and the editing and web tools are not offered,
  a `Write` call is refused and `touch` is denied by the read-only profile, nothing is written; the
  state file and `GET /v1/dot` report the run without goals; `GET /v1/agents` lists the bot and
  `POST /v1/agents/dot/run` answers with the bot's instructions; after a restart with the bot paused
  and research overdue, no research run starts and `GET /v1/dot` says "Your bot is paused."
- `tests/runner-ssh.test.ts` (opt-in `ORVLET_TEST_SSHD=1`): an unprivileged sshd on 127.0.0.1 with a
  scratch HOME as a runner: `runner check`, `agent run --runner` with a Bash tool call that runs on
  the runner, handoff of a local session (files copied, context carried, remote identity recorded),
  `runner attach`, and a routine of a `serve` started on the runner. No local credential reaches it.
- `sdk/node/test/*.test.ts`: the SDK against the real CLI.


### Integration fixture lifecycle

Headless integration fixtures register fake-model cleanup with the test context immediately after
opening its listener, before home creation or CLI startup. A startup error (including a stale
bundle without `serve`) must close that listener and finish the failed test. The startup helper
also terminates a child that fails to become ready; it never leaves a test server behind on timeout.
A subprocess regression test deliberately fails startup and verifies bounded exit and a closed
model port. This is fixture cleanup, not a change to server authorization or socket guards.

## Message lifecycle, resumable streams and shutdown

Message ids and lifecycle states, cancelling a queued message, `cancelQueued` interrupts, the
re-initialized and truncated-history event stream (`reinit`, `history_truncated`) and the
`shutting_down` rejection are specified in [sdk-host-control.md](sdk-host-control.md) (rows 1768, 1824
and 1785).

## Network posture (row 2397)

`orvlet serve` binds only 127.0.0.1, ::1 or localhost; any other `--host` (0.0.0.0, a LAN address, `::`) is refused at start with
"must be a loopback address" and the user is pointed to an SSH tunnel. Every request first passes `checkRequestOrigin`: a Host that is
not this loopback listener and port, or any Origin other than the server's own, is answered 403 on every method. Every API route then
needs a bearer token (401 without one), and no cookie or other ambient credential exists, so a cross-site POST has nothing to ride on.

Deliberately not built, pending an owner decision: a non-loopback bind unlocked by an access token of at least 16 characters, and a
separate CSRF token on POST. The first widens the network surface (the project forbids open binds); the second protects only
cookie-style authentication, which this server does not use.

Executed: `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/headless-server-network-posture.row2397.test.ts` 2/2 and
`tests/headless-server.test.ts` Host/Origin test, against the built CLI.

## Trusted origins (row 2375)

`isAllowedServerRequest` accepts an optional `trustedOrigins` list (normalized by `normalizeTrustedOrigins`: exact
lowercase `scheme://host[:port]`, http/https only, no wildcards). A request whose `Origin` is not the server's own is
refused unless it is on the list; the loopback `Host` check always applies first. Not yet built: wiring from a
settings editor, and the Swift engine gateway (`LANSharing.swift`), which still refuses every `Origin`.

### Row 3173 service lifecycle integrity

The service manager remains the sole process owner. Installation validates the unit label before
writing a path or issuing a manager command. The label is a bounded identifier, never a path.
Uninstall first confirms the unit is absent or successfully stops it; manager failure preserves
the unit and reports failure rather than claiming the process stopped. All profile data remains.
Linux restart reloads the unit before restarting, and fails if that reload fails. Status distinguishes
a running process from a loaded but stopped unit. These corrections do not qualify the retained
GUI-less Local Host and phone-page criterion: that requires the same remote-control owner, native
credential admission and conversation lease path as the desktop.

Generated units preserve literal argument bytes: systemd percent specifiers and command environment
expansion must not reinterpret user paths. Unit values containing control characters are refused.
The installed self-invocation carries its required environment (including Electron Node mode).
The service environment cannot relocate HOME, USERPROFILE, XDG home folders or Orvlet data/storage
roots through service.env; ordinary provider configuration variables remain owner-configurable.

## GUI-less Local Host integration (row 3173)

The service uses the existing Local Host composition and agent stdio runtime. Task state,
interaction state and CommandInbox admission remain there. A reusable non-React adapter holds
only a conversation lease while projecting a task or submitting a phone action. Desktop and
headless callers use the same projection and decision policy through public package contracts.
The adapter must release its lease on success, refusal, timeout, disposal and transport failure.
Disposal prevents a late snapshot or acknowledgement from publishing a result. It never retries
an accepted command. Stop retains the foreground execution fence from the live snapshot.
Workspace identity and remote session identity stay attached to the caller's existing scoped
transport; no path-only lookup may choose a different owner.

The listener/controller remains the single owner of pairing, devices and the allowlist.
Optional native desktop facilities are injected capabilities; a headless host cannot emulate
them or start a BrowserWindow. Native credential admission must precede listening; unreadable
existing encrypted records stay untouched. CLI credential fixture seams are test-only.
The full retained criterion includes explicit chosen LAN/Tailscale binding with a warning,
loopback by default, unchanged phone-page operation and a person answering ordinary approvals.
High-risk approval remains refused. These are requirements, not claims of runtime acceptance.

The service uses the shared Host provider-auth resolver and applies the administrator's
provider allowlist before the shared, identity-scoped project provider switch. Both
apply before provider startup and credential resolution. Helper and cloud credential sources
return request-local keys, headers or AWS credentials for the configured endpoint.
A provider edit during credential access invalidates the result. Native engine access
remains a desktop capability. The service reads Workspace Memory and automatic recall
from the same normalized settings as the desktop Host, with Workspace Memory off by
default.

The headless composition does not provide the optional GitHub lookup capability. The phone's
existing PR panel reports it unavailable; it never implicitly launches `gh` or asks for sign-in.
The base pairing, tasks, approvals and stop journey remains on the selected listener.

The old service wrapper's `--max-runs` flag belongs to `orvlet serve` and its ACP run table.
It is rejected with a recovery message by the Local Host service, rather than silently ignored
or used to introduce a second task-admission owner. Existing units with that flag must be
reinstalled without it; standalone `orvlet serve --max-runs` is unchanged.


### Linux service native credentials (row 3173 review 98364146)

The primary systemd clause requires a functioning Linux service, independently of the additional
macOS GUI-less phone journey. `service run` selects a service-specific Secret Service backend on
Linux through the existing KeychainBackend/CredentialCipher ports. Ordinary CLI `auto`, explicit
keychain and encrypted-file selection remain unchanged. On Linux the Local Host provider-credential
port uses that same existing CLI selection; only the phone control store uses the service native key.
Installing native support must not switch
the key used to read existing CLI credential records. No existing ciphertext is adopted or reset.

The Linux service requires `/usr/bin/python3`, PyGObject (`gi`), the libsecret Secret-1 introspection
binding, a session D-Bus Secret Service and an existing unlocked default collection. For Debian-like
systems the binding is supplied by `python3-gi` and `gir1.2-secret-1`; installing these and configuring
or unlocking the user's keyring is an explicit operator action, never a service download or prompt.
The protected `/run/user/<uid>` directory supplies a fixed per-user lock location. Missing runtime
directory at key creation, native library, bus, default collection, locked item/collection, corrupt/duplicate items
or permission errors fail closed before listening with recovery guidance. An empty successful search
in an unlocked collection alone means absent. No plaintext, machine-derived or encrypted-file
fallback is used by this service backend.

A bounded owned Python child performs libsecret calls off the Node event loop. Input (including a
new key) travels through stdin, results through a bounded private pipe; secrets never enter argv or
logs. The service enforces a 15-second timeout and terminates only that child. Native exceptions are
reduced to fixed error codes. Search requests load secrets without requesting unlock. Creation holds
an OS flock on an owner-only non-symlink regular file in the verified runtime directory; it re-reads
under that lock, then calls Item.create_sync without REPLACE. Concurrent Orvlet processes converge
on the first key. No lockfile unlink/recreation or stale-PID deletion is used; the OS releases the
lock on exit. A non-cooperating external duplicate is rejected, never overwritten or merged.

Native API fixtures must be explicit test seams, with `ORVLET_ENV=test`; production ignores them.
Acceptance executes the generated systemd ExecStart command through `service run`, not just the
backend factory: an available native API reaches the real shared listener; missing and locked
backends refuse, preserve protected data and never listen. Linux host qualification and fixture
execution are reported separately. Existing macOS backend selection and phone behavior are retained.

### Linux systemd OOM protection (`orvlet service protect`, row 3307)

Linux hosts running `systemd-oomd` or experiencing memory pressure from child coding agents can
terminate the user's background Orvlet Host service before reclaiming agent memory.
`orvlet service protect` manages a systemd user drop-in that shields the Orvlet service without
touching unrelated units, user data, or credentials:

```text
orvlet service protect [--oom-score-adjust <n>]
orvlet service protect --status
orvlet service protect --remove [--dry-run]
orvlet service protect --dry-run [--oom-score-adjust <n>]
```

- **Platform boundary.** Supported strictly on Linux (`platform === "linux"`). On macOS (`darwin`)
  and every other non-Linux platform, `orvlet service protect` (including `--status`, `--remove`,
  and `--dry-run`) writes a plain-English unsupported message to `stderr`, performs zero filesystem
  mutations and runs no external commands, and exits with code `1`.
- **Managed drop-in (`apps/orvlet-cli/packages/cli/src/serve/service-unit.ts`, `user-manager-oom.ts`):**
  - Writes `<unitDir>/<unitName>.d/90-orvlet-protect.conf` (mode `0644`, creating `<unitName>.d`
    when absent) with `[Service]`, `ManagedOOMMemoryPressure=omit`, `OOMPolicy=continue`, and
    `OOMScoreAdjust=-200` (optional `--oom-score-adjust` integer from `-900` to `0`, default `-200`).
    Setting `OOMScoreAdjust` below `0` takes effect when the user manager permits lowering the
    process OOM score (for example via user-manager configuration); `ManagedOOMMemoryPressure=omit`
    and `OOMPolicy=continue` apply directly in user systemd units.
  - Validates `ORVLET_SERVICE_LABEL` and `ORVLET_SERVICE_UNIT_DIR` with the same strict identifier
    guards as `install`/`restart`/`uninstall` before touching any path.
- **Reload and `systemd-oomd` watch restoration (`user-manager-oom.ts`):**
  - Applying or removing the drop-in runs `systemctl --user daemon-reload`. On reload failure the
    command reports the error and exits with code `1`.
  - After a successful `daemon-reload`, runs the best-effort `RESTORE_OOMD_WATCH_SCRIPT` helper:
    because systemd's user manager `-.slice` shares the `user@<uid>.service` cgroup and reports
    `auto` to `systemd-oomd` across reloads (`systemd/systemd#43174`), mirroring an active
    `ManagedOOMMemoryPressure=kill` policy from `user@<uid>.service` onto `-.slice` keeps the
    system watch intact without failing when `systemd-oomd` is absent.
- **Modes:**
  - **Apply (default):** Requires the Orvlet service unit to be installed (exits `1` otherwise),
    writes `90-orvlet-protect.conf`, reloads systemd, restores the `systemd-oomd` watch, and notes
    that `orvlet service restart` applies `OOMScoreAdjust` to an already-running process.
  - **`--dry-run`:** Prints the exact drop-in path, rendered directives, and reload/watch steps
    without creating directories, writing or removing files, or running `systemctl` (exit `0`).
    Combines with `--remove` to preview removal.
  - **`--status`:** Read-only inspection of the drop-in file, expected directives (`active` /
    `drifted` / `not configured`), and best-effort `systemctl --user show` properties. Mutates no
    files. Exits `0` when configured and matching, `3` when installed but missing or drifted, and
    `1` when the service is not installed or the platform is unsupported.
  - **`--remove` (`--undo` alias):** Deletes only `90-orvlet-protect.conf` and removes `<unitName>.d`
    only if empty (preserving any user-authored drop-ins, the service unit, `service.env`, logs,
    tasks, settings, and credentials), then reloads `systemctl --user daemon-reload` and restores
    the watch. Succeeds cleanly (exit `0`) if protection was already absent.
- **Testing seams:** Respects `ORVLET_SERVICE_LABEL`, `ORVLET_SERVICE_UNIT_DIR`, and optional
  `ORVLET_SERVICE_CGROUP_ROOT` / `ORVLET_SERVICE_PROC_ROOT` for isolated CPU-only unit tests
  without touching real host systemd units or `/sys`/`/proc`.
- **Separate entitlement-gated half of row 3307:** The native macOS Passkey/WebAuthn preview
  browser bridge half of ledger row #3307 requires an Apple managed-browser entitlement and a
  macOS/Xcode Swift build; it is explicitly tracked as separate entitlement-gated work and is not
  implemented by this Linux systemd service-protection slice.
- **Verification (`apps/orvlet-cli/packages/cli/test/service-protect.row3307.test.ts`):** Pure unit
  tests for drop-in rendering/parsing and `RESTORE_OOMD_WATCH_SCRIPT`, plus isolated fixture tests
  covering apply, `--status` (configured/missing/drifted), `--dry-run`, `--remove`/`--undo`
  (preserving sibling user drop-ins and data), invalid label/option rejection, `daemon-reload`
  failure propagation, `RESTORE_OOMD_WATCH_SCRIPT` watch mirroring against fake `systemctl`, and
  clean non-mutating refusal on macOS (`darwin`). Not run: live Linux `systemd`/`systemd-oomd`
  kernel pressure test.
