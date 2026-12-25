# Detached terminal handoff lifecycle

## Goal

With **Keep terminals running after quit** enabled, a task explicitly handed to the integrated
terminal continues in its Orvlet CLI TUI after the desktop app quits. The TUI keeps using the
existing session-driver lease, so another runtime cannot drive the task at the same time. The
setting remains off by default. Agent launches without a session handoff and ordinary task runtimes
are unchanged.

Implemented (row 367): the program keeps running in the terminal host with a non-secret
task/handoff identity; the lease is bound to that program's process as soon as it exists; a new
Local Host restores the handoff entry, banner and **Take back control** after the runtime validates
the exact owner; and a restored handoff whose program exits is handed back.

## Runtime operations (`session/terminalHandoff`)

- `bind { sessionId, token, handoffId, ownerPid }`: token-checked. The Local Host sends it from the
  terminal service's start callback with the process id the terminal host reported. The lease
  records `handoffId` and `ownerPid`; a lease already bound to another handoff id is not rebound.
  While unclaimed, a bound lease is live when its owner process or its grantor is alive; once
  claimed, only the claimant counts, as before. The window between the program's creation and the
  bind reaching the runtime (one local RPC) is the only time the grantor alone keeps the lease.
- `inspect { sessionId, handoffId, ownerPid }`: `owned` only when the lease names exactly this
  handoff id and owner process and its driver (claimant, else owner) is alive; otherwise
  `notOwned`. No token is returned or needed.
- `releaseRecovered { sessionId, handoffId, ownerPid }`: removes the lease only when it names exactly
  this handoff id and owner and neither the owner nor a claimant is still alive (`released`);
  `stillRunning` while one is; `stale` for anything else.

Every change to a lease file (grant, bind, claim, release, recovered release) runs under the
repository's file lock for that lease (`acquireFileLock` on `<sessionId>.json`, the `.lock` folder
next to it), so the runtime's `bind` and the terminal program's claim cannot overwrite each other's
fields; each re-reads the lease inside the lock before it writes. A lease operation holds that lock
for milliseconds, so a lock whose owner record is older than 30 seconds is reclaimed even if the
recorded process id is alive again (a crashed holder whose pid was reused cannot wedge the lease).

Process identity. The lease records, next to each process id it trusts (grantor, bound owner,
claimant), that process's start time (`grantedByStart`, `ownerStart`, `claimedByStart`: `/proc`
on Linux, `ps -o lstart=` elsewhere with the fixed environment `PATH=/bin:/usr/bin`, `LC_ALL=C`, `LANG=C`, `TZ=UTC0` that every `ps` start-time reader shares (`@orvlet/shared/process-start`: session driver leases, workspace hook trust owners and external agent keepers), so the reading never depends on the caller's locale or time zone), taken when the id is written. A recorded process counts as
running only when its id is alive and its current start time equals the recorded one; when the start
time cannot be read now, the id check alone is used. This applies to every lease decision: whether a
lease is live, whether a claim is refused, `release`, `inspect` and `releaseRecovered`. A reused
process id (for example an unrelated `sleep` that got the old TUI's pid) therefore neither keeps the
lease nor makes Take back control retry forever. Leases written before this field existed fall back
to the id check.

## Restore in a new Local Host

- The handoff service lists the terminal host (`listDetachedHandoffs`, which never starts a
  terminal host) the first time its list, begin or Take back control runs. A session with handoff
  metadata, a live process and an absolute workspace key (local projects; a key that is not a path
  is skipped) is restored only when `inspect` answers `owned`. Forged, stale, foreign or lease-less
  sessions are left alone and never adopted.
- A restored entry is `active`, has no terminal id and holds no token. The renderer shows it like
  any handoff: its banner and **Take back control**.
- **Take back control** of a restored entry ends exactly that terminal-host session
  (`stopDetachedHandoff`, which refuses a session without handoff metadata), waits up to 10 s for
  its process to exit, then calls `releaseRecovered`, retried like an ordinary release while the
  program is still running.
- When a restored program exits by itself, the next list hands it back through `releaseRecovered`.
  Whether a restored program still runs is decided from the terminal host's own session list (the
  session is gone or marked exited), not from the process id alone, so a reused process id cannot
  keep a dead handoff alive; without a terminal host answer the process check is used.
- A failed listing or a failed `inspect` (for example the runtime was still starting) does not
  end recovery for this Host: the next list, begin or Take back control tries again. Only a
  completed pass (every session answered `owned` or `notOwned`) is final.

## Ownership and protocol

- The Local Host alone grants the existing task lease and prepares the TUI command, arguments and
  environment. The renderer still supplies only the opaque handoff id.
- When keep-running is enabled and the terminal host advertises the version-2
  `detached-handoff-create` capability, the Local Host passes that prepared launch to the detached
  host. A host without the capability is left running; the TUI starts in the Local Host and a
  notice explains that it will end when Orvlet quits.
- The detached host owns only the PTY process and scrollback. Its session record contains the
  workspace key and `{ taskId, handoffId }`; the session-driver token is never part of host
  metadata. The TUI receives the token through its process environment over the authenticated
  private socket.
- The session-driver lease is bound to the exact task, handoff id and live detached TUI process as
  soon as that process is created. While it is alive, that owner keeps the lease live even if the
  original grantor exits before the TUI claims the token. A claim with the token must match this
  lease and live owner; a stale or superseded token cannot claim it. This closes the startup window
  in which a reopened desktop runtime could otherwise load the task before the TUI claims it.
- On restart, the Local Host may restore a handoff only after an internal runtime check confirms
  that the listed terminal-host session's exact task id, handoff id, workspace identity and live
  PTY process match the stored lease. This check returns no token. Missing, dead, stale or foreign
  owners are not adopted, and filesystem path equality alone never identifies a remote workspace.
- A recovered handoff restores its banner and **Take back control** action. Taking control stops the
  exact validated terminal-host session, waits for that process to exit, and releases only the
  matching task/handoff/owner lease. The release token remains inside the runtime boundary.
- Agent launches and shells have no handoff metadata. Generic background-terminal reattach skips
  sessions that do have it, so a task TUI cannot be mistaken for a shell. The count used to add
  automatic reattach tabs must apply that same eligibility rule; a detached handoff alone adds no
  ordinary terminal tab.
- The TUI CLI remains the only owner of the task and keeps the established tool permission,
  owner/lease, stale-run and CommandInbox admission rules.

## Event order

1. **Open in terminal** grants the task lease and creates a one-time Host-side launch record.
2. If a compatible terminal host is available, the Host sends its validated program, bounded argv,
   environment and non-secret handoff identifiers. The terminal host starts the same CLI TUI with
   `--resume <taskId>`.
3. On app quit, the Local Host closes the private socket. The terminal host detaches the PTY and
   leaves the TUI running; the TUI's own runtime continues the task under its lease.
4. A later terminal-host client lists the PTY's non-secret task/handoff identity and live process
   id. The new Local Host asks the workspace runtime to validate that exact owner against the lease
   before restoring the handoff pane state.
5. When the TUI exits, its CLI runtime releases its token-matched lease. If the terminal host exits,
   its PTY receives the established shutdown signals and the next load may clean a stale lease.

## Failure and safety

- Keep-running is opt-in. With the setting off, handoffs retain the existing Local Host PTY path.
- A host without the capability receives no handoff command and is not terminated to force an
  upgrade. The Host runs the handoff locally and reports the limitation.
- The terminal host validates the task/handoff ids, `--resume` target and bounded argument vector
  again at its socket boundary.
- The host never stores the token in session metadata or logs. It keeps handoffs separate from
  ordinary background-shell reattach.
- Remote workspaces remain ineligible for local terminal handoff.

## Verification boundary

`packages/services/test/terminalHostDetachedHandoff.test.ts` proves protocol validation and that a
real PTY process remains alive after the Local Host socket disconnects, then can be reattached and
stopped through the terminal-host protocol. It also verifies ordinary background-terminal counts and
claims exclude detached handoff PTYs.

`tests/terminal-handoff-after-quit.test.ts` runs the real protocol agent, the real terminal host and
real PTYs across Local Host lifetimes: the lease is bound to the program; with the grantor counted as
exited before the claim, no other runtime can load or grant the task; a new Local Host restores
exactly the owned handoff (a forged handoff id and a lease-less session are not adopted, and no token
reaches the entry); Take back control stops only that program and releases the lease, after which
the desktop resumes the task; and a restored handoff whose program exits is handed back on the next
list. In that first case the terminal program is a stand-in shell and the grantor's death is
simulated by replacing its pid in the lease with an exited process. A second case runs the real
Orvlet CLI TUI (`apps/orvlet-cli/packages/cli/dist/orvlet.cjs`) as the handed-off program against a
scripted local model: the TUI claims the lease from its own process, a prompt typed in the TUI reaches
the model, the first Local Host quits before the model answers, the turn completes in the TUI with no
Local Host running, and after a restart the restored handoff is taken back and the desktop runtime
shows both the prompt and the answer. These tests do not establish Electron quit/relaunch UI
acceptance (the banner rendered in a real window); that remains a separate gate.

Interrupted-turn banners may separately include the bounded, redacted terminal-output receipt from
[`specs/interrupted-terminal-scrollback-v153-row-1230.md`](interrupted-terminal-scrollback-v153-row-1230.md).
That read-only text snapshot is not process or handoff restoration.
