# Herd: Orvlet's agent runtime

## Goal

Orvlet's own counterpart to herdr (`specs/herdr-integration.md`), built on parts Orvlet already
has. Each terminal pane of a window shows whether its agent is working, blocked, done or idle, and
scripts and other agents can list, read, wait for, prompt and report on those panes through a local
socket API and the `orvlet herd` CLI, and coding agents can keep running after their window closes or
Orvlet quits ("Persistent agent panes"). The Agents page also follows the terminal pane service of each attached remote endpoint
("Remote hosts").

## Ownership

- **PTYs** of agent panes belong to the window's Local Host terminal service, or to the existing
  terminal host (`specs/persistent-terminals.md`) when **Keep coding agents running after quit**
  (`herdKeepAgentsRunning`) is on. No new daemon is added.
- **Pane status** is computed in the Local Host from the PTY output it relays and the process id the
  terminal host reports (v3), for local and hosted panes alike. The terminal host still holds no task, session or credential state.
- Main is not involved. The Local Host's `IHerdService` (`packages/services/src/herd/`, a managed
  module registered in `architecture-policy.yaml`) merges native panes and herdr sessions into one
  view for the renderer.

## Persistent agent panes

Implemented. Settings → Terminal → Background terminals → **Keep coding agents running after quit**
(`herdKeepAgentsRunning`, off by default, available only while **Keep terminals running after quit**
is on). With it on, a coding agent the agent launcher starts (`specs/agent-launchers.md`: a launch
carries `agentId`) runs as a program session of the terminal host (protocol v3,
`specs/persistent-terminals.md`) instead of a local terminal, so it keeps running when its window
closes or Orvlet quits. The Local Host prepares the program from the launcher handoff; the renderer
never sends a command. Prepared detached task handoffs (`specs/terminal-handoff.md`, workspace tasks)
can also run in the terminal host when it advertises `detached-handoff-create`; they count toward the
shell cap. Without that capability they run locally. A restored window reattaches a kept agent like a
shell, with its scrollback, under its own label. Agents have their own cap of 16 next to the 16
shells. Turning the sub-option off applies to agents started afterwards; **End all background
terminals** ends kept agents too. A v2 host is ended at the handshake, as protocol changes already do.

Limits: a kept agent's `ORVLET_HERD_SOCKET` names the socket of the window that started it, so after
that window closes the agent's own reports fail until it is restarted; status of a kept agent is
still shown, since the next window reads its process and output.

## Status

The classification (`app/paneStatusTracker.ts` with the pure `domain/agentDetection.ts`) uses the
foreground process, a rendered screen, the last OSC 0/2 title, the last OSC 9;4 progress report, a
fresh typed terminal notification, an explicit report, and the previous status. A fresh explicit
report has priority. Otherwise a recognized Orvlet notification may report `blocked` or `done`
before manifest detection; unrecognized notification text never determines status. Manifest rules
then classify the rendered screen, title or progress region. A known agent with no matching rule is
`idle`; an unrecognized foreground process is `unknown`. A working-to-idle transition and the exact
Orvlet “turn finished” notification latch `done` until the user views the pane: its terminal tab
becomes active while the terminal panel is visible, its side-pane terminal tab is selected in a
visible side-pane region, or Read is used on the Agents page. Both selected terminal panes count
as viewed when the side pane is split across two visible regions. A mounted but hidden terminal
panel or side pane does not count as viewing the pane, and inactive retained tabs do not acknowledge
`done`. The Agents page keeps its own pane watch and Read acknowledgement. New working or blocked
screen evidence clears the latch. An exact
Orvlet “approval needed” notification reports `blocked` for at most 30 seconds;
a matching screen rule then owns the status. Explicit reports remain highest priority.

Implemented in the Local Host for its own terminals (`packages/services/src/herd/app/paneStatusTracker.ts`),
sampled every 2 s only while something watches: an open terminal panel (each tab with a detected
agent shows its state next to its title), a visible side pane containing terminal tabs (each
terminal tab with a detected agent shows its state next to its title), or the Agents page's
Terminal agents section. The
foreground program of a terminal is its controlling terminal's process group (`tpgid`) and that
process's command name, read from `/proc` on Linux and with `ps` elsewhere
(`adapters/foregroundProcess.ts`), and is mapped to an agent with herdr's process-name table
(`identifyAgent`). The screen is recent output replayed into a headless terminal of the pane's size
(`@xterm/headless`, `adapters/virtualScreen.ts`), so in-place redraws are applied as the user sees
them. Terminal title and progress are read from OSC 0/2 and OSC 9;4. While status is watched, the
tracker consumes newly arriving PTY data through the terminal data event for both local and hosted
panes; it does not rediscover notifications by rescanning historical scrollback. Its bounded,
incremental parser recognizes non-progress OSC 9, OSC 99 title/body notifications, and OSC 777
`notify` actions, but maps only the TUI's fixed “Orvlet: approval needed.” and “Orvlet: the turn
finished.” messages to status. Other notification bodies are untrusted output: they are not used as
status, rendered, logged or persisted. A blocked notification expires after 30 seconds; a done
notification remains latched until acknowledgement or later working/blocked screen evidence. A new
explicit report takes precedence, and pane removal or stopping the watch disposes its data listener
and parser. Disposal also closes event admission before unsubscribing: queued callbacks from the old
listener cannot change status after a pane is removed or a new watch starts. Viewing a pane (Read)
turns a latched done into idle. Terminals kept in the terminal host
(v3) report their process id, so their foreground program and data events are read the same way.

Screen states use herdr's own detection manifests and rule engine
(`packages/services/src/herd/domain/agentDetection.ts`, a port of `src/detect/manifest.rs`): a rule
matches when its region text (`whole_recent`, `bottom_non_empty_lines(N)`, `osc_title`, prompt-box
and prompt-marker regions, …) satisfies its `contains`, `regex`, `line_regex`, `all`, `any` and `not`
gates; the first matching rule with the highest priority wins, and a known agent with no match is
idle. Rust regex syntax is translated to JavaScript; a rule whose pattern cannot be translated is
skipped, never approximated (all 141 rules of the bundled manifests translate). The 22 manifests are
copied unchanged from herdr at a pinned revision into `packages/services/src/herd/manifests/herdr/`
(Apache-2.0, recorded in `third-party/copied-components.json` and the third-party notices) and turned
into a data module by `scripts/generate-herd-manifests.mjs` (`--check` verifies it is current).
User overrides may later live in `~/.orvlet/herd/agent-detection/`. Manifests are never downloaded or
updated remotely, unlike herdr's own remote manifest updates.

## Socket API

Implemented in the Local Host (`adapters/herdSocketServer.ts`), off by default: Settings → Coding
agents → **Terminal agent socket for scripts** (`herdSocketApi`); turning it off closes the socket.

- The socket and its token live in `<Orvlet data>/herd/` (0700): `herd-<host pid>.sock` (0600) and
  `herd-<host pid>.token` (0600, 32 random bytes, a new one each start). The Host creates the folder
  at start, and files left by Hosts that are no longer running are removed when a socket starts.
  Every connection must start with `{"id","method":"hello","params":{"token"}}` within 1 second;
  anything else is answered `unauthorized` and the connection is closed without reading further.
  Up to 16 connections and 4 subscriptions; lines over 1 MiB close the connection. At most 8 of the
  16 may be waiting for their `hello` at once: a new connection closes the oldest waiting one (and
  takes a waiting one's slot when all 16 are used), so processes without the token can never keep
  a token holder, who sends `hello` at once, out of the socket.
- The folder is private state of the command sandbox (`orvletPrivateStateLocations`): a sandboxed
  command can neither read the token nor connect to the socket (Seatbelt deny rules on macOS, an
  empty tmpfs over the folder with bubblewrap), so an agent's sandboxed command cannot type into the
  user's terminals through it. Commands the user runs in Orvlet terminals are not sandboxed and can.
- A socket that fails to start (for example a path too long for a Unix socket) is logged and leaves
  the setting usable: the next change of the setting tries again.
- Frames and results follow herdr's shapes (`{ id, method, params }`; `{ id, result: { type, … } }`
  or `{ id, error: { code, message } }`), and a connection may carry many requests. Methods: `ping`,
  `workspace.list`, `pane.list`, `agent.list`, `api.snapshot`, `pane.read` (at most 500 lines),
  `pane.send_text` and `agent.prompt` (at most 2,000 characters; prompt adds Enter),
  `pane.report_agent` (`working`, `blocked`, `idle` or `unknown`; it decides the pane's status until
  released, replaced or 30 minutes old), `pane.release_agent`, `pane.hibernated`, `pane.hibernate`,
  `pane.wake` (`specs/terminal-agent-hibernation.md`), `agent.wait` (`until` states, at most
  10 minutes) and `events.subscribe` (`pane.agent_status_changed`, `pane.created`, `pane.closed`;
  a subscriber that falls more than 1 MiB behind gets `events_lost` and is closed).
- Pane ids are `w<n>:p<terminal id>`, with `w<n>` numbered per workspace for the Host's lifetime; an
  id whose workspace part is not the pane's own is `not_found`.
- Overlapping pane samples join the same in-flight sample and await its result. Before publishing,
  the tracker reconciles the result against the current pane owners; an async process or screen read
  for a pane that was removed or replaced cannot reintroduce that old pane. `agent.wait` checks a
  fresh sample before watching, so an already-matching state returns immediately. Its timeout covers
  the initial sample and watch setup, and closing the connection disposes the watch and timer. A
  synchronous first watch callback is disposed after the watch call returns if it already matched.
- The enabled socket server owns one event journal and one status watch for its lifetime. Each
  pushed event has a random server-lifetime `stream_id` and strictly increasing safe-integer
  `sequence`. `api.snapshot` returns the same stream cursor alongside its fresh panes. The journal
  retains at most 512 events and 1 MiB (conservatively measured), with no persisted terminal text.
  Events captured while clients disconnect remain replayable within that bounded retention.
- `events.subscribe` accepts an optional exact `{ stream_id, after_sequence }` cursor with the usual
  subscriptions filter. It atomically attaches live delivery and replays retained events after that
  cursor. A foreign stream, future cursor or retention gap reports `events_lost`; clients obtain a
  new snapshot and subscribe from its cursor. Filters may skip sequences deliberately. Replays
  preserve original sequence numbers and never claim that missing events were delivered.
- Subscription acknowledgement precedes queued replay/live events. The existing 1 MiB pending
  write limit still emits `events_lost` and closes slow subscribers. Connection closure wins over
  admission, clears queued delivery and releases subscriber slots exactly once. The single journal
  watch closes with its server; subscribers keep no second accepted event history.
- Explicit pane reports and recognized fixed Orvlet status notifications publish each transition
  immediately while watched, including multiple notifications in one PTY data chunk. A fresh
  explicit report retains precedence, and stale/disposed pane data cannot publish. Arbitrary screen
  and foreground-process classification still uses 2 s sampling; changes visible only between those
  samples remain outside this event guarantee. Journal restart/setting toggles create a new stream;
  reconnect cannot replay events from the previous Host lifetime.
- A local terminal started while the socket is on gets `ORVLET_HERD_SOCKET` (the socket path) and
  `ORVLET_HERD_PANE_ID` (its own pane id), so an agent or hook in it can report on its own pane
  (`shared/src/herd-socket.ts`). Terminals in the terminal host and terminals started before the
  socket was turned on get neither.

## herdr-compatible reports

Implemented, off by default: Settings → Coding agents → **Accept herdr agent reports**
(`herdSocketHerdrReports`), available only while the terminal agent socket is on. With it on, the
same Host also serves `herdr-<host pid>.sock` (0600) in the same private folder. Like herdr's own
socket it has no token, and like herdr it answers one request per connection and then closes it.
It accepts only `ping`, `pane.report_agent` and `pane.release_agent`, with the same pane ids,
validation, 30-minute report expiry and release-by-source as the token socket; herdr's `done` state
is recorded as `idle`, which the tracker latches as done until the pane is viewed. Every other
method (read, send text, prompt, list, snapshot, wait, subscribe, hello) is answered `forbidden`, so
a process without the token can set a pane's reported status but never read or type into a terminal.
The folder stays private state of the command sandbox, so a sandboxed command can reach neither
socket.

Limits of the report-only socket, so a process without the token cannot starve or flood the Host:
- It has its own connection cap of 4, separate from the token socket's 16, so idle report
  connections can never block `hello` on the token socket. A report connection that has not sent
  a full request line within 2 seconds is closed, and an answered connection is destroyed 500 ms
  after its answer is sent even if the client never closes its side (a half-open client cannot keep
  its slot).
- It accepts at most 20 reports or releases in a burst and 10 per second after that, across all its
  connections (a token bucket); beyond that it answers `rate_limited` and records nothing, so a
  flood cannot push older events out of the 512-event journal. `ping` is not limited.
- `params` must be a JSON object; anything else is treated as empty and fails validation.

On both sockets, a report's `agent` (at most 100 characters), `message` (at most 200) and `source`
(at most 100, used for release matching and never displayed) are stored (cut to length on whole code points) without control characters,
terminal escape sequences or invisible formatting: CSI, OSC, other ESC sequences, C0/C1 controls,
bidirectional controls (U+202A–202E, U+2066–2069, U+061C), zero-width and directional marks
(U+200B–200F), U+FEFF, line/paragraph separators (U+2028/2029) and lone surrogates are removed; tabs
and newlines become spaces. A report can therefore never write escape sequences or reorder text in a
list, a terminal or the Agents page. `orvlet herd list` strips the same from the
agent and folder it prints.

A local terminal started while both settings are on also gets herdr's pane variables:
`HERDR_ENV=1`, `HERDR_SOCKET_PATH` (the report-only socket), `HERDR_PANE_ID` (the same id as
`ORVLET_HERD_PANE_ID`) and `HERDR_WORKSPACE_ID` (`w<n>`). herdr's agent integrations, which report
with `pane.report_agent` over `HERDR_SOCKET_PATH`, and the Orvlet CLI's own herdr reporter
(`specs/herdr-integration.md`, "Reporting into herdr") therefore report to their Orvlet pane.
Turning the option off closes that socket; terminals started afterwards get no herdr variables.
herdr discovery (`specs/herdr-integration.md`) never lists `<Orvlet data>/herd/herdr-<pid>.sock`,
so a Host started from an Orvlet terminal does not mistake it for a herdr server. A herdr command
typed directly in such a terminal reaches the report-only socket and gets `forbidden` for anything
but reports. `HERDR_TAB_ID` is not set (Orvlet panes have no herdr tabs), and `resume_argv` in a
report is ignored.

## CLI

Implemented in the `orvlet` CLI (`apps/orvlet-cli/packages/cli/src/herd-command.ts`), a light
command that loads no runtime: `orvlet herd list`, `pane read <pane> [--lines N]`,
`pane send-text <pane> <text>`, `pane report [<pane>] --state <state> [--agent] [--source]
[--message]`, `pane release [<pane>] [--source]`, `pane hibernate <pane>`, `pane hibernated`,
`pane wake <hibernated id>`, `agent prompt <pane> <text>`, `agent wait <pane>
[--until done,idle] [--timeout seconds]` and `api snapshot`; `--json` prints the raw result. The
socket is `--socket`, else `ORVLET_HERD_SOCKET`, else the only live `herd-<pid>.sock` in
`<data base>/.orvlet/herd/` (several live sockets must be chosen with `--socket`). The socket and
token must be this user's and not symlinks. `report` and `release` default to `ORVLET_HERD_PANE_ID`;
`agent wait` waits for done or idle unless `--until` says otherwise. When the desktop's data folder
was moved in Settings, the CLI outside an Orvlet terminal needs `--socket` (or `ORVLET_DATA_BASE_DIR`).
It never starts Orvlet, never retries and exits 1 with the socket's error code on failure.

## Remote hosts

The Agents page reads each attached remote endpoint's existing `IHerdPaneService` through its
registered remote session accessor. Its server Local Host owns terminal processes, classification,
and watch counts; the renderer owns only a transient view. One endpoint section is keyed by the
explicit remote session ID, never by a filesystem path or host label. Repeated tabs on one endpoint
create one watch. Two endpoints with equal paths, pane IDs or labels remain separate. A tab whose
remote session is unavailable shows a disconnected section and never falls back to local services.
The production disconnect flow clears the tab's remote session ID. Such a tab retains a disconnected
section keyed by its trimmed remote workspace identity, else its history ID or tab ID; this key is
presentation only and never resolves services by path or host label. Repeated tabs with the same
retained identity share that disconnected section. The ordinary remote workspace reconnect flow
restores the session ID and registers replacement services independently for each endpoint. A failed pane watch offers Retry for that watch only, without starting a transport or an
agent, hidden retries, or changing inference concurrency.

Pane subscriptions are admitted before the initial watch snapshot. A delivered event supersedes
that pending snapshot. Service replacement immediately hides the previous service's panes; late
snapshots and callbacks are ignored after cleanup, and that watch is released exactly once. Read,
acknowledge and confirmed Send text use the section's originating service and terminal ID. Removing
or reconnecting one endpoint releases only its own watch. Pending send confirmations cannot send
through a row that was removed or whose service was replaced.

When a remote Host's stdio closes (host lost, server killed), the connection's RPC client is
disposed at once (`packages/server/src/remote/connect.ts`): in-flight and later calls through that
endpoint's services reject with `ConnectionClosed` instead of waiting for the owner to dispose the
connection, so a Read or Send started just before one host dropped fails instead of hanging. The same
happens when the SSH backend reports a disconnect (keepalive loss) before the stdio stream closes.
Other endpoints are unaffected.

Running the persistent terminal host on Linux SSH hosts remains a separate feature.

Real two-host acceptance: `tests/herd-ssh-two-hosts.test.ts` (opt-in, `ORVLET_TEST_SSHD=1` and
`ORVLET_TEST_REMOTE_RELEASE=<built remote asset release>`) starts two unprivileged OpenSSH servers on
127.0.0.1, deploys and connects the real remote Host to each, runs a terminal agent on each with the
same workspace path and the same terminal ID, follows both endpoints' `IHerdPaneService`, reads,
acknowledges and sends text per endpoint, kills one remote Host while the other keeps answering, and
reconnects the first independently. The renderer section/key logic is covered by
`packages/ui/test/agentManagerRemoteTerminalAgents.row1439.test.tsx`; a real Electron window with two
SSH hosts is not part of that test.

## Agent session icons

Coding agents are detected from their foreground program by the bundled manifests (`kiro`,
`muse`, `antigravity`, `claude`, `codex`, `gemini`, `cursor`, `copilot`, `qwen`, `opencode` and the
other aliases in `terminalAgentIcon.tsx`) like every other CLI agent, so their panes get the same
status, needs-input badge, notifications and rich input. A terminal tab running one (in the terminal
workbench or the side pane) shows its own mark before the status text; agents without a catalog entry
show the status text alone (rows 2650 and 2498).

The terminal toolbar recognises the agent in the shown terminal from the command being run: it
shows the agent's mark again with its live status (Working, Needs you, Done, Idle, Failed) and a
**<agent> Input** button. The button opens a multi-line composer under the terminal with the same
mark and status; Enter sends the whole text (through the terminal's bracketed paste, so newlines
reach the agent as lines) and Shift+Enter adds a line. Nothing is sent until Enter or Send. The
same composer is in Terminal tools. `terminalAgentCatalog.tsx` maps each agent id to its mark,
colour and launch commands; `terminalAgentFromCommand` recognises `kiro-cli`, `npx
@anthropic-ai/claude-code`, `sudo -u me codex` and other launcher forms in tests.

## Cockpit

**Agent Session Cockpit…** in Terminal tools opens one list of every open terminal in every Orvlet
window (row 2490). Each row shows the window's own label, folder, the detected agent (with its mark
from `terminalAgentIcon.tsx`) and the status the shell or agent emitted through the status protocol:
Working → **Running**, blocked → **Waiting for input**, done → **Finished**, failed → **Failed**,
idle → **Idle**. Rows sort waiting first, then running, finished, failed and idle, so the session
that needs the user is at the top.

Each window publishes its open terminals over a private `BroadcastChannel`
(`terminalCockpit.ts`); the cockpit asks every window for a snapshot and merges the replies. A
click focuses the session: the cockpit switches this window to the session's workspace tab when
needed, then asks the owning window to activate the tab and focus its terminal. Nothing is sent to
the shell, and no pane output is copied into the cockpit.

## Limits

- Status from output on full-screen agent interfaces is approximate; manifests target the stable
  lines each agent prints.
- The herdr-compatible report socket has no token by design (herdr's integrations send none); it is
  opt-in, private to the user and limited to status reports.
- Upgrading to terminal host protocol v3 ends running v2 shells, as documented for protocol changes.

## Verification

Table-driven classifier tests with recorded output tails per agent; terminal host tests for v3
program sessions and status events while detached; socket tests for the token handshake, the
compatibility subset (the herdr connector of `specs/herdr-integration.md` driven against Orvlet's
own socket) and the sandbox denial of the private folder; CLI tests against a test host.

Executed: `packages/ui/test/terminalAgentCatalog.row2498.test.ts` and
`packages/ui/test/terminalAgentIcon.test.tsx` (the catalog, command recognition and per-agent marks);
`tests/fixtures/terminal-agent-toolbar-real-app.row2498.mjs` (real app, row 2498);
`packages/ui/test/terminalCockpit.row2490.test.ts` and
`tests/fixtures/terminal-cockpit-real-app.row2490.mjs` (four sessions from two windows; Running,
Waiting for input and Idle from OSC 7501 are proven in the real app. Finished is still unproven:
the viewed done pane was acknowledged to Idle before the cockpit sampled it; the fixture now keeps
the done tab in the window whose running tab stays active).
`tests/herd-persistent-electron.manual.ts` (real Electron under Xvfb: both settings on, an
agent started from Settings keeps running after Orvlet quits, and the next start restores its tab
with its screen), `packages/services/test/terminalHost.test.ts` (real node-pty: a v3 program session with its
label, pid and own cap; a launched agent kept in the host after its window closes and reattached
under its label, with Herd seeing its process), `tests/herd-socket-api.test.ts`, `tests/herd-cli.test.ts` (the CLI against the real socket
server with a scripted pane backend) and `tests/herd-electron.manual.ts` (real Electron under Xvfb:
tab status, socket list/read/wait, the pane variables and the built CLI reporting from inside the
terminal).
