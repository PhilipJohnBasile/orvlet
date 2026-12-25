# Open a task in the terminal (TUI handoff)

## Goal

**Open in terminal** on a local task starts the Orvlet terminal interface (the CLI's TUI, the same
program as `orvlet --resume <task>`) attached to that task, in Orvlet's integrated terminal. While
the terminal drives the task, the desktop shows that the task is being driven from the terminal
and does not send anything to it. Handing back (quitting the TUI, closing its terminal tab, or
**Take back control**) returns the task to the desktop, which then shows everything the terminal
did.

Only one driver at a time. The desktop never double-drives a task: no prompt, retry, edit, queue
command, loop, scheduled run or approval answer from the desktop reaches a task while the terminal
drives it, and the TUI cannot attach to a task the desktop still drives.

Design idea (per-session native TUI with chat/TUI handoff) follows Agent Orchestrator's "Native
TUI mode per session" and "Chat ↔ TUI handoff"; no code was copied from it.

The integrated terminal is the only place the TUI is opened. Orvlet does not open Terminal.app,
iTerm or any other application (that would need an Apple Events automation prompt), and it does
not change any terminal settings.

## Why a lease handoff

The desktop runtime and the TUI are separate agent runtimes (processes) that use the same session
store. Neither can attach to the other's in-memory session. A handoff therefore moves the session
between runtimes: the desktop runtime drops its in-memory copy of the task, the TUI loads it from
storage, and on the way back the desktop loads it again from storage. The **session driver lease**
guarantees that at most one runtime has the task loaded to drive it.

## The session driver lease

A lease is a file `{session store folder}/session-drivers/<taskId>.json` (next to the session
database, so an isolated `ORVLET_DESKTOP_HOME_DIR` or `HOME` isolates it) that exists only during a
handoff:

```json
{
  "version": 1,
  "sessionId": "…",
  "driver": "terminal",
  "token": "<random, 32 bytes base64url>",
  "grantedAt": 1767000000000,
  "grantedByPid": 123,
  "claimedAt": 1767000001000,
  "claimedByPid": 456
}
```

- It is written with exclusive create (`wx`) and permissions `0600` in a `0700` folder, so two
  grants cannot both succeed. A stale file is replaced.
- **Live** means: claimed and the claiming process is alive; or not yet claimed and the granting
  process (the desktop runtime) is alive. Anything else is **stale** and is ignored and removed.
  Process liveness is `kill(pid, 0)`.
- The token is never logged, never shown and never written anywhere else than the lease file (mode
  `0600`) and the TUI process environment (`ORVLET_SESSION_HANDOFF_TOKEN`).

Enforcement (single source of truth: the lease file, read by every runtime):

1. **Loading a task** (`createOrvletApp` for an existing session, used by the desktop runtime's
   cold resume, `session/resume` and the TUI's `--resume`): with a live lease, loading is refused
   with "This task is being driven from the terminal. Hand it back to use it here." unless the
   process presents the lease's token and the lease is unclaimed or claimed by a dead process, in
   which case it claims the lease (`claimedByPid`, `claimedAt`). The claim is released (the file
   removed, when the token still matches) when that app closes.
2. **Executing a v4 command** for a task (every command with a session id, after admission): with
   a live lease the command fails with `guard.sessionDrivenFromTerminal`. Admission order in the
   CommandInbox is unchanged: the check runs in the executor, so a command admitted before the
   lease is written runs normally and makes the grant fail as busy (below). In the granting
   runtime the task is no longer loaded, so admission already rejects its commands
   (`proto.sessionNotFound`) and a load is refused by rule 1; the executor check covers a runtime
   that still has the task loaded (another window's runtime for the same project).
3. **Desktop commands never carry the token**, so a desktop runtime can never claim a lease.

Standalone use of the CLI is unchanged: without a lease, `orvlet --resume` behaves as before.

## Protocol

One runtime method, `session/terminalHandoff` (`@orvlet/shared/terminal-handoff`), params
validated with zod:

- `{ op: "grant", sessionId }` → `{ sessionId, token }`. Refused when the task does not exist, is
  a subagent or temporary chat, already has a live lease ("already open in a terminal") or is busy
  ("The task is still working. Wait for it to finish or stop it first."): a running turn,
  pending approval or question ("…waiting for your answer"), queued messages, or other
  residency-blocking work. Order: the lease is written first (so new commands and loads are
  refused), then the busy check, then the task's resident runtime is deactivated through the
  resident pool's deactivation (the same operation idle recycling uses, `reason: "handoff"`;
  subscribers do not block it, the request's own operation lease is allowed). Work that is only
  finishing a turn that just ended (title, memory, persistence) is waited for up to 5 s, polled
  every 100 ms; a pending answer or queued message refuses at once. On failure the lease is
  removed.
- `{ op: "release", sessionId, token }` → `{ status: "released" | "stale" | "stillRunning" }`.
  `stale` when the file is missing or holds another token (no-op; old handoffs cannot release a
  newer one). `stillRunning` when the claiming process is alive (the Host must stop the terminal
  first). Otherwise the file is removed.

## Ownership

```text
renderer (task menu, pane banner) ── ITerminalHandoffService (Local Host; state + terminal)
   Host: grant ─ IOrvletAgentService.terminalHandoff ─> workspace runtime (lease file, deactivate)
         launch ─ ITerminalService.create({ handoffId }) ─ node-pty or terminal host: <Orvlet CLI> --resume <task>
         pty exit / Take back ─ dispose pty, wait for exit ─ release ─> workspace runtime
```

- The **Local Host** owns the handoff state (`packages/services/src/terminalHandoff/`): one entry
  per task (workspace key `workspaceIdentity?.trim() || workspacePath`, task id, handoff id,
  token, terminal id, state `starting | active | returning`). It is the only component that
  starts or stops the TUI process, and it tells the renderer through `onDidChange` and `list()`.
  Remote workspaces are refused ("Open in terminal needs a local project."). While local data
  encryption is on (or its status cannot be read), the handoff is refused before any grant ("Open
  in terminal is not available while local data encryption is on: the terminal interface cannot
  read encrypted tasks."): the TUI is the plain `orvlet` CLI, which has no Host to ask for the
  storage key (`specs/encrypted-storage.md`, "Key").
- The **terminal service** spawns the program for a handoff only from a launch it takes (once)
  from the handoff service by `handoffId` (the same parameter also carries agent launches prepared by
  the Host's agent launcher service, `specs/agent-launchers.md`; ids are random UUIDs and each is
  taken from the service that issued it); the renderer never supplies a command, arguments or
  environment. With **Keep terminals running after quit** enabled, a handoff launch may use the
  persistent terminal host only when it advertises `detached-handoff-create`; other prepared
  programs stay local. A host without that capability is not terminated and the handoff runs locally
  with a notice that it will end when Orvlet quits. The program is the same agent CLI the Host runs (`resolveDefaultOrvletAgentCommand`
  with its entry script, run with `ELECTRON_RUN_AS_NODE=1` in the packaged app), with the
  arguments `--resume <taskId>`, the working folder of the project, the Host's sanitized
  environment plus `ORVLET_SESSION_HANDOFF_TOKEN` and the workspace identity variables. A launch
  not taken within 60 seconds is dropped and the handoff released.
- The **renderer** (`packages/ui/src/terminal-handoff/`) opens a side-pane terminal tab for the
  handoff (titled "Orvlet: <task title>", in the task's workspace; side-pane tabs are not
  restored on the next start) and renders the task pane's panel. It keeps no handoff state of its
  own: it reads the Host's list and change events.
- The agent service's grant/release calls are Host-internal (`orvletAgentInternalPorts.ts`), not
  methods of `IOrvletAgentService`, because every method of a registered service is reachable over
  RPC; the token therefore never reaches the renderer.
- Main is not involved; no IPC channel is added. Owner/lease routing of the task realtime bus,
  stale-run defenses, tool permissions and CommandInbox admission ordering are unchanged.

## Event order

1. **Open in terminal** → Host `begin`: refuses when an entry exists for the task; creates the
   entry (`starting`), calls `grant`. On refusal the entry is removed and the message is shown.
2. Host registers the launch and returns `{ handoffId }`; the renderer opens the terminal tab
   with it; the terminal service takes the launch, spawns the TUI, the entry becomes `active`
   with its terminal id.
3. The TUI loads the task (claiming the lease with the token). The task pane releases its
   conversation subscription (and drops any kept-warm projection of the task) and shows "This
   task is being driven from the terminal." with **Take back control** in place of the
   conversation and composer. The menu item is offered only for local tasks that are not running.
4. Hand back:
   - the TUI exits (the user quit it) or its tab is closed → pty exit → Host `release`;
   - **Take back control** → Host stops the terminal (the pty is closed: SIGHUP, then the process
     group is ended as for any integrated terminal) and waits for its exit (up to 10 s), then
     `release`.
     A `stillRunning` answer is retried for 5 s; after that the entry stays `returning` with "The
     terminal program is still running" and **Take back control** can be pressed again.
5. After `released`/`stale` the entry is removed; the pane drops any kept-warm projection and
   subscribes again, which loads the task from storage and shows the terminal's turns.

Stale-run defenses: every release names its token; a release for an old handoff is a no-op. If the
Local Host exits while the TUI uses a local PTY, the terminal and runtime end with it, leaving a stale
lease that the next load ignores and removes. If the detached terminal host owns the TUI, a Local
Host disconnect leaves that prepared process running under its existing session-driver lease.
The terminal host records only `{ taskId, handoffId }` metadata; it never records the token.

The handoff service's entry and token are in Local Host memory. As soon as a program starts in the
terminal host, the Host binds the lease to its handoff id and process (`bind`), so the lease stays
live while that program runs even if the granting runtime exits before the program claims it. The
detached TUI continues to drive the task while Orvlet is closed. A newly opened Local Host restores
the handoff entry, its banner and **Take back control** from terminal-host metadata after the
runtime confirms the exact task, handoff id and live owner (`inspect`); see
`specs/terminal-handoff-after-quit.md`.

## Conflicts

- Open in terminal while the task works, waits for an approval or has queued commands: refused
  (busy), nothing changes.
- Open in terminal twice: the second is refused ("already open in a terminal").
- Sending from the desktop while the terminal drives (another window, a loop, a scheduled run, a
  remote-control phone): the command fails with `guard.sessionDrivenFromTerminal`; the composer
  in this window is hidden anyway.
- `orvlet --resume <task>` started by hand while the terminal drives (no or wrong token): refused
  with the message above.
- A TUI that switches to another task (`/new`, `/resume`) releases its claim when the old app
  closes; the desktop keeps showing the banner until the terminal exits or Take back control.

## Verification

- `apps/orvlet-cli/packages/bootstrap/test/session-driver-lease.test.ts`: grant/claim/release,
  exclusive create, token mismatch, stale leases (dead granter, dead claimant), live leases refuse
  loads without the token, claim by token, release of another token is a no-op.
- `apps/orvlet-cli/packages/bootstrap/test/session-terminal-handoff.test.ts`: grant refuses busy
  sessions and removes its lease; grant deactivates the resident runtime; the v4 executor refuses
  commands for a leased task; release answers `stale`, `stillRunning`, `released`.
- `packages/services/test/terminalHandoffService.test.ts`: begin/launch/exit/take-back order, one
  entry per task, launch taken once and expiring, refusals for remote workspaces, `stillRunning`
  retry, stale tokens.
- `packages/services/test/terminalHostDetachedHandoff.test.ts`: bounded argv and identity validation,
  a real PTY-backed TUI process surviving Local Host socket disconnect, and reattachment to the same
  handoff process without exposing its token in host session metadata.
- Real app (isolated profile, scripted model): open a finished task in the terminal, run a turn in
  the TUI, see the banner and a refused desktop send, quit the TUI and see the turn in the desktop.
