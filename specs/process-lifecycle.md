# Child process lifecycle

## Goal

No process that Orvlet starts outlives the process that owns it. Killing Electron Main with
SIGKILL (a crash, an out-of-memory kill, `kill -9`) leaves nothing behind: no Local Host, agent CLI,
MCP or LSP server, command started by the agent, environment dev server, Apple Foundation Models
bridge, Computer Use helper or Orvlet Engine.

## Owners and how each child ends

| Child | Owner | Ends when its owner dies because |
| --- | --- | --- |
| Local Host, scheduler (Electron utility processes) | Main | Electron ends utility processes when the browser process goes away. |
| Renderer, GPU and other Electron helpers | Main | Chromium process model. |
| Computer Use helper (`orvlet-computer-use`) | Main | It reads requests on stdin and exits on stdin EOF (`native/computer-use/main.swift`). |
| Orvlet Engine (`orvlet-engine`, `specs/orvlet-engine.md`) | Main | It exits within 1.5 s of stdin EOF, and it runs in its own process group behind the parent-death watchdog (`orvletEngineProcess.ts`). |
| Voice helper (`orvlet-voice`, `specs/voice-input.md`) | Main | It reads requests on stdin and exits on stdin EOF (`native/voice/main.swift`); Main also stops it after 3 minutes without a dictation session. |
| Train and export processes: the Python worker (`orvlet_train.py`), pip, llama.cpp's GGUF converter and `orvlet-engine quantize` (`specs/train-and-export.md`) | Main | Each runs in its own process group behind the parent-death watchdog (`training/trainingProcess.ts`); the worker also stops at end of stdin. Quit sends `stop` and ends the group after 3 s. |
| Apple Foundation Models bridge (`orvlet-foundation-models`) | Main | It never reads stdin, so it runs behind the parent-death watchdog in its own process group (`foundationModelsProcess.ts`). |
| `ollama serve` that the user started from Settings → Local models with chosen limits (`specs/ollama-server-limits-row-626.md`) | Main | It runs in its own process group behind the parent-death watchdog (`ollamaManagedServer.ts`); Stop and quit send SIGTERM, then SIGKILL to the group after 10 s. A start in progress at quit spawns nothing more and stops a server that is still starting. Never started at launch or restarted on its own. |
| Managed engine install steps (git, cmake, pip) and the managed engine server (`llama-server`, ComfyUI) the user installed and started from Settings → Local models → Managed engines (`specs/managed-engine-installs-row-1631.md`) | Main | Each runs in its own process group behind the parent-death watchdog (`managedEngines/managedEngineProcess.ts`); Cancel, Stop and quit send SIGTERM to the group, then SIGKILL after 3 s (steps) or 10 s (server). Never started at launch or restarted after an exit. |
| An enrolled engine the user started from its start command in the memory lease broker (`specs/unified-memory-lease-broker.md`) | Main | It runs in its own process group behind the parent-death watchdog (`memoryLease/memoryLeaseSpawn.ts`); escalation sends SIGTERM, then SIGKILL, to the group. Never started at launch. |
| Agent CLI and everything in its process group (MCP stdio servers, LSP servers, the node REPL host) | Local Host | The CLI exits within 1.5 s of stdin EOF (`protocol-lifecycle.ts`), and the parent-death watchdog ends its whole group (`orvletAgentProcessManager.ts`). |
| Commands the agent runs (bash tool, background shells) | Agent CLI | Each command's own process group runs behind the watchdog (`node-execution-adapter-run.ts`). |
| Explicitly configured TUI status-line script | Interactive CLI | One owned process group behind the parent-death watchdog; bounded execution, cancellation, disable/unmount and shutdown stop the group (`specs/tui.md`, "User script"). |
| Network allowlist proxy listener (`specs/command-sandbox.md`) | Agent CLI | It is a loopback listener inside the agent CLI process, not a child: the kernel closes it with the process. It is open only while an allowlist command runs and is closed with the execution adapter. |
| Interactive terminal sessions (`TerminalStart`) | Agent CLI | node-pty makes the program a session leader; a companion watcher on the fd 3 pipe ends that process group when the CLI dies (`specs/interactive-terminals.md`). |
| Device tool commands, `emulator` processes and an adb server Orvlet started (`specs/device-tools.md`) | Agent CLI | Each runs in its own process group behind the watchdog; the adb server is started as `adb server nodaemon` so it does not daemonize. Booted iOS simulators belong to macOS's CoreSimulator service, not to Orvlet. |
| Formatters run after edits | Agent CLI | Run through the Bash command runner, behind the same watchdog (`specs/auto-format.md`). |
| Environment setup, cleanup, actions and dev servers | Local Host | Each run's process group runs behind the watchdog (`environmentProcessRunner.ts`). |
| Recipe success checks | Local Host | Each check's process group (sandbox wrapper, shell and its children) runs behind the watchdog (`successCheckRunner.ts`). |
| Integrated terminal shells | Local Host | node-pty closes the pty master; the shell receives SIGHUP. |
| Integrated terminal shells with **Keep terminals running after quit** on (off by default) | Terminal host (detached, per user and data folder) | Deliberate exception, bounded by `specs/persistent-terminals.md`: the host ends its shells and exits 24 h after its last client disconnected, 30 s after it has none left, on **End all background terminals**, when the setting is turned off, and when a Local Host starts with the setting off. A SIGKILL of the host closes the pty masters, so the shells receive SIGHUP. Agent commands never run in it. |

Short-lived commands (git, `ps`, login-shell capture, `open`) are awaited by their caller and are not
covered separately.

Process-tree cleanup (`packages/services/src/process/processTreeSnapshot.ts`) reads the process
table with `ps` to find an owned child's descendants and its process group. On a Linux host where
`ps` cannot run (minimal container images without procps, such as `debian:bookworm-slim`), it reads
`/proc/<pid>/stat` instead (parent pid, process group, start ticks), so descendants are still
found and no warning is logged. Only when neither `ps` nor `/proc` is readable does the read log
one English warning and return an empty table, as before. macOS always uses `ps`.
Verification: `packages/services/test/processTreeSnapshotProcFallback.test.ts` (parser, fixture
`/proc`, missing `ps` with and without `/proc`), and the same checks run inside a
`debian:bookworm-slim` container without procps (receipt
`docs/parity-workstreams/receipts/missing-easiest-first-20261009/row666/`).

The table has two readers with the same `ps` arguments, 1 s timeout, 64 MiB output limit, parser,
`/proc` fallback and failure handling, so they give the same results for the same table:

- **Asynchronous** (`processTreeSnapshotAsync.ts`): one non-blocking `execFile("ps")`; the Linux
  `/proc` fallback and the per-pid `/proc/<pid>/stat` refinement use `fs/promises` with at most 32
  reads in flight. It never calls `spawnSync`, never spawns a process per pid, and on any failure
  returns an empty table (which signals nothing). `terminateProcessTreeAndWait` and the agent stdio
  transport's cleanup snapshot use it. One awaited termination reads the table once for its first
  pass (group snapshot, root check, live capture and the current-identity filter all use that one
  table) and once more only if the force timer runs. The force pass checks after its read whether
  the wait already settled and then signals nothing, so it never signals a process that the
  synchronous force timer (which is cleared on settle) would not have signalled.
- **Synchronous** (`processTreeSnapshot.ts`): `spawnSync("ps")`, kept only for the synchronous
  fire-and-forget `terminateProcessTree` used by `dispose()` and other callers that cannot await
  (shutdown and exit paths).

Ownership and kill-safety rules are unchanged in both: only identities whose pid, start time and
process group match the current table are signalled, the owned group is signalled only while the
root is still owned, and a failed read signals nothing. For awaited cleanup, an unreadable
or empty table cannot certify that a live child or a previously observed descendant has exited.
On POSIX, when the root of an explicitly owned detached group has exited and no tracked PID
survives, probe the group with signal zero before reporting clean shutdown, including with a readable
table and a saved snapshot. Members can join after capture and before the leader exits. Report a
surviving or inaccessible group separately
by group ID. Such a probe never grants permission to signal its members or a reused PID.
Report lingering processes or an unverified group as incomplete cleanup. The force pass may observe previously tracked
PIDs for this report, but it must verify ownership again before sending any termination signal.
Verification: `packages/services/test/processTreeSnapshotAsync.test.ts` (async and sync give the
same snapshot and filter results for a live tree, one `ps` per awaited termination, a second one
only when the force timer runs, `/proc` fallback and failure parity).

Opt-in exception: with **Keep the Orvlet Engine running after Orvlet quits** on
(`specs/persistent-provider-hosts.md`), Main starts a provider host keeper in its own session
without the watchdog; the keeper owns the engine (behind the keeper's watchdog), and both end at the
keeper's idle timeout, on **End all**, or at the next quit with the setting off.

## Parent-death watchdog

`@orvlet/shared/parent-death-watchdog` wraps a command that is spawned with `detached: true` (its
own process group) on POSIX hosts (macOS and Linux remote hosts). On `win32` (which lacks `/bin/sh`
and POSIX fd-3 `exec` wrappers), `wrapWithParentDeathWatchdog` returns `{ file, args, wrapped: false }`
unchanged so Windows processes launch directly without spawning `/bin/sh`:

- The parent spawns `/bin/sh -c <script> orvlet-parent-watchdog <command> <args…>` with an extra
  pipe at fd 3 whose other end only the parent holds (`withParentDeathWatchdogStdio`,
  `attachParentDeathWatchdog`).
- The script forks a watcher that ignores SIGTERM, SIGHUP and SIGINT and blocks in the shell's
  `read` builtin on fd 3, closes fd 3 and `exec`s the command. The command therefore keeps the pid,
  process group, environment and stdio it had without the wrapper; a Node `shell` spawn is turned
  into an explicit shell argv first.
- The watcher reads EOF when the parent's end closes: the kernel closes it when the parent dies, and
  the parent destroys it when it sees the child exit (or fail to spawn). The watcher then sends
  SIGTERM to the process group, waits 3 s and sends SIGKILL to the group, which ends the watcher
  too. Nothing polls and the parent runs no timer.
- The parent never writes to the pipe and unrefs it, so it neither keeps the parent's event loop
  alive nor changes how the parent stops the child (SIGTERM/SIGKILL to the group).
- Failure semantics: if `exec` fails (a missing executable), the child exits with status 127 and the
  shell's message on stderr instead of a spawn `ENOENT` error; a bad `cwd` still fails the spawn.

## Restart backoff and crash-loop stop

A supervised child that fails at startup must not be started again as fast as callers retry. A real
run with a stale agent bundle (every agent CLI exited during startup) restarted the agent about
1,180 times in a few minutes: the Local Host started a new agent for every caller that needed one,
and the renderer's and Host's retries needed one several times a second.

`@orvlet/shared/restart-backoff` is the shared policy. It performs no I/O and owns no timer; the
supervisor asks it how long to wait before the next start and tells it how each process ended:

- A process that ran for at least `healthyAfterMs` before it ended resets the policy, so a crash
  after a healthy run is restarted at once.
- Consecutive fast failures wait 0 (the first restart is prompt), then 0.5 s, doubling to a 30 s cap,
  with ±20 % jitter.
- Five fast failures within 60 s stop restarts ("blocked") until the user asks to try again. After
  Try again the next start happens at once; if that process fails fast again, restarts stop again
  immediately instead of running another round.
- A stop the supervisor asked for (quit, idle recycle, workspace dispose, request-timeout recycle)
  never counts as a failure.

Nothing restarts in the background: a start still happens only when something needs the child.

**Agent CLI (Local Host, `orvletAgentProcessManager.ts`).** One policy per workspace key and lane
(chat, plugin, mcp-status). `healthyAfterMs` is 30 s. The end of a runtime is counted when its
protocol closes without a Host termination intent (before its exit is observed, so an immediate
retry already sees the delay) or when its spawn fails. `getClient` waits out the delay before it
resolves the command, so a workspace dispose or manager dispose during the wait aborts the start
through the existing admission signal and spawns nothing; the start generation, admission and
disposal checks after that wait are unchanged, and so are owner/lease routing and runtime
CommandInbox admission (they sit above `getClient`). While blocked, `getClient` throws
`ORVLET_AGENT_RUNTIME_START_BLOCKED` without spawning. The stop is published per workspace
(`getAgentRuntimeStartBlock`, `onDynamicAgentRuntimeStartBlock`) with the failure count, the last exit
status and the last stderr line (credentials redacted). The conversation pane shows "The agent can't
start" with that line and **Try again** (`retryAgentRuntimeStart`), which clears the stop for every
lane of the workspace and starts the chat runtime once. A task that could not load (its pane shows the
connection error with **Reconnect** instead of the composer) shows the same banner above the error,
so Try again is reachable there too. Pressing **Reconnect** there is the same explicit user ask: when
the workspace is start-blocked it first clears the stop and starts the runtime once
(`retryAgentRuntimeStart`), then resubscribes (specs/session-auto-reconnect.md, row 2555). The
automatic reconnect retries never clear the stop; only the two buttons do.

**Orvlet Engine (Main, `orvletEngine.ts`).** `specs/orvlet-engine.md`, "Restart policy": the same
policy with three failures in a minute and one minute of healthy running. A start that fails (early
exit, no readiness) now counts like a crash; before, only exits after a successful start counted, so
a broken engine was started again by every request (the Model library polls downloads every second
while one is active). The request that needs the engine waits out the delay; concurrent requests
share one start. Start (or Load) clears the stop.

Supervised children checked for the same flaw (2026-09-26):

| Child | Restart behaviour | Result |
| --- | --- | --- |
| Agent CLI (chat, plugin, mcp-status lanes) | Started on demand by every caller; no limit. | Fixed: shared policy above. |
| Orvlet Engine | Crash hold existed, but start failures were not counted. | Fixed: shared policy above. |
| Apple Foundation Models bridge | Started once at launch; one more attempt on a system-assigned port when the default port is in use. Never restarted after an exit. | No loop possible. |
| Voice helper, Computer Use helper | Started on demand for a user request; an exit rejects the pending requests. No automatic caller retries. | No loop: one start per user action. |
| PDF text helper | One `execFile` per PDF file during an indexing pass, with a 2-minute timeout; a failure skips that file. | No loop. |
| MCP stdio servers (agent CLI) | Connected at session setup; after a lost connection a tool call reconnects at most once. | Bounded by tool calls; no background loop. |
| LSP servers (agent CLI) | `server-slot.ts` already counts crashes in a window, backs off exponentially and stops after `maxRestarts`. | Already safe. |
| DAP adapters (agent CLI) | Started per debug session; not restarted. | No loop. |
| Remote server (SSH/Docker) | Reconnects only when the user reconnects. | No loop. |
| Local Host, scheduler (utility processes) | Not restarted by Main after an exit; the startup screen offers Retry. | No loop. |
| Storage preparation workers | Bounded: one sequential re-run after a 20 s wait for its turn. | No loop. |

## Verification

- `tests/fixtures/agent-process-cleanup-real-app.row2905.mjs` exercises Stop with a terminal
  program and a foreground Bash command following a disposable project file. Both must be
  running before Stop, both must end, and an independent control process must survive.
  A standalone long sleep is refused by the Bash tool and cannot establish this precondition.

- `tests/parent-death-watchdog.test.ts`: argv and stdio shape, the shell-spawn conversion used by
  the agent's command runner, unchanged stdout/stderr/exit status, SIGKILL of a real parent ending a
  group whose child ignores SIGTERM, and no watcher left after a normal exit.
- Real desktop run (2026-09-25, isolated profile, macOS): with the Local Host, an agent CLI with its
  node REPL MCP server, an environment dev server (`python3 -m http.server`), the Foundation Models
  bridge and the Computer Use helper running, `kill -9 <Main pid>` left no process from that tree
  after 3 s.
- `tests/orvlet-engine-process.test.mjs`: SIGKILL of the process that started an engine fixture
  leaves no engine after 3 s. The real desktop result for the Orvlet Engine is recorded in
  `specs/orvlet-engine.md`.
- `tests/restart-backoff.test.ts`: the shared policy (defaults, the delay sequence with jitter and
  cap, five fast failures in 60 s, a healthy run resetting it, expected stops not counting, Try
  again allowing one start).
- `packages/services/test/orvletAgentRestartBackoff.test.ts` (a fake agent that exits at once, spawns
  capped per test): a caller retrying as fast as the runtime disappears gets five starts with growing
  delays and then `ORVLET_AGENT_RUNTIME_START_BLOCKED` without further spawns (before the fix: one
  start per retry, 30 in 3.7 s); a healthy run resets the delay and the count; Try again starts one
  runtime and a new fast failure blocks again; a workspace dispose cancels a start that is waiting
  out its delay.
- `tests/orvlet-engine-process.test.mjs`: an engine that exits before readiness is started three
  times for twelve requests and then held until Start (before the fix: twelve starts).

## Login-shell environment (shell snapshot)

At startup the Host runs the user's login shell once (`$SHELL`, else zsh, bash, sh; `-ilc` for zsh
and bash) with a bootstrap `PATH` and a 4-second deadline, and reads its environment between two
markers (`captureLoginShellEnvSnapshot`). Commands the agent starts get that `PATH` and an allowed
list of variables (version managers, cloud profiles, locale, SSH agent, and the tool-env
passthrough) through `buildRuntimeProcessEnvPatch`; other variables are not copied. Only the
environment is captured: aliases and shell functions are not. A profile that hangs is killed with
its process group at the deadline and the bootstrap `PATH` is used instead.

Verification: `tests/login-shell-env-snapshot.test.ts` runs the real zsh and bash with a temporary
HOME whose profile adds a tool folder and exports variables: the snapshot has them, the patch keeps
the allowed ones and drops an unlisted one, a command started with the patch runs the profile's
tool, aliases are absent, and a profile that sleeps is cut off at the deadline with no process left.

## Kernel audit-token and boot-identity process recovery (row 3295)

Numeric PIDs alone can wrap and be reassigned after a crash or reboot. For detached helpers and
managed local engines owned by Electron Main (`packages/desktop/src/main/processRecovery/`),
recovery binds each tracked child to an unforgeable kernel process identity and the current OS boot
session while keeping **zero** task or session state in Main:

- **Ownership and boundaries**: `backendRecoveryLease.ts` in `packages/desktop/src/main/processRecovery/`
  owns recovery lease files under `<appDataDirectory>/orvlet-backend-recovery` (`0o700` owner-only
  directory). Main owns only native daemon/engine process lifecycles; workspace task and session
  state remain owned exclusively by each window's Local Host and workspace CLI runtime.
- **Process identity token (32 bytes / 64 lowercase hex characters)**:
  - **macOS (`macProcessAuditToken.ts`, `packages/desktop/native/process-audit-token/main.c`)**:
    reads the kernel `TASK_AUDIT_TOKEN` (8 `uint32` words; PID at byte offset 20) through
    `libSystem.B.dylib` (`mach_task_self`, `task_name_for_pid`, `task_info`, always releasing the
    Mach port via `mach_port_deallocate`), verifies executable path via `proc_pidpath` and parent
    PID via `proc_pidinfo(PROC_PIDT_SHORTBSDINFO)`, and delivers `SIGTERM` / `SIGKILL` via
    `proc_signal_with_audittoken` so a recycled PID can never receive a signal. Supports both an
    async off-main-thread pure-C CLI helper (`createMacProcessAuditTokenHelperProvider`, configured
    via `ORVLET_PROCESS_AUDIT_TOKEN_BIN` with zero external npm dependencies) and the `koffi`
    `libSystem.B.dylib` backend.
  - **Helper resolution on Apple Silicon macOS.** Main honors the explicit
    `ORVLET_PROCESS_AUDIT_TOKEN_BIN` override first. Otherwise it looks for the regular, executable
    `process-audit-token/orvlet-process-audit-token` under Electron's resources directory. This
    asynchronous lookup is shared by concurrent users. Development sessions without that resource
    can use `koffi`. Missing identity data never permits a numeric-PID signal. Desktop recovery
    is macOS-only. Remote Linux workspaces have no authority over these records.
  - **Packaging.** The desktop `prepare:process-audit-token` step compiles the existing C helper
    with the macOS SDK for arm64. The packaged application needs that helper because its runtime
    dependency set omits `koffi`. Before signing, packaging verifies the executable against the
    staged bytes. A missing, substituted or non-executable file fails packaging.
- **Owner-only lease records (`0o600`)**:
  - Written only after verifying `launcher` token, `backend` token, parent-child ownership
    (`parent(backendPid) === launcherPid`), optional expected executable realpath, and unchanged
    `backend` token after inspection.
  - Opened with `O_NOFOLLOW` (`O_EXLOCK` on macOS creation,
    `O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_SHLOCK` on read) and rejected if not a regular single-link
    file (`nlink === 1`, `uid === getuid()`, `(mode & 0o077) === 0`, size `<= 512` bytes).
  - Keyed by `scope` (`SHA-256` of canonical state directory and installation/executable path) and
    `bootId` (`sysctl -n kern.bootsessionuuid` on macOS).
- **Relaunch orphan recovery and listener verification**:
  - Records from a previous `bootId` or incomplete writes are unlinked immediately without signaling
    any process in the current boot.
  - Same-boot records signal `SIGTERM` (5 s grace) followed by `SIGKILL` (1 s grace) **only** when
    the recorded `launcher` token is gone, the `backend` PID still carries the exact recorded token,
    and a successful parent lookup shows a different parent. Recheck ownership before escalating
    to `SIGKILL`. If a parent lookup fails, preserve the lease for another recovery attempt.
  - **Writers**: `installKeptEngineSupport` (`providerHost/providerHostMain.ts`) leases the Orvlet Engine this Main
    starts directly (keep-running off, or Metal capture on) with the engine executable as the expected binary and releases
    the record when the engine exits. An engine started through a keeper belongs to its keeper, not to Main, and is never
    leased here; a kept external-agent keeper survives quit by design and is never leased either.
  - `managedOllamaListener.ts` (`ownsOllamaListener`) integrates `processRecovery` so callers that
    supply `expectedToken` reject a loopback listener whose numeric PID was recycled to a different
    process identity, and exposes `createManagedListenerRecoveryLease` for Main-owned engine
    supervisors.

Verify 32-byte token encoding, macOS-only platform enforcement, private file modes, stale boot and
recycled PID refusal, preservation of a live launcher or unreadable parent, and escalation for a
reparented child in `packages/desktop/test/processRecovery.row3295.test.ts`. Exercise the packaged
helper lookup, packaging checks and real kernel operations with disposable children in
`packages/desktop/test/processRecoveryPackagedHelper.row3295.test.ts`. A packaged desktop crash
and relaunch with a managed engine is a separate acceptance scenario.
