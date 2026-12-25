# Coding-agent panes restored after the Mac restarts

Ledger row 1642. Persistent coding-agent panes (`specs/herd.md`: **Keep coding agents running**,
which needs **Keep terminals running after quit**) survive window close and app quit because the
private terminal host keeps them (`specs/persistent-terminals.md`). A restart, shutdown or logout
ends the terminal host and the agents with it. This feature saves what is needed to bring those
panes back, and offers to do so at the next launch. Nothing restarts without the user choosing it.

## What is saved

The window's Local Host owns a restore record for each coding-agent pane it started in the
terminal host (`terminalService` reports start and exit; the agent launcher knows the agent):
host session id, workspace key and path, the pane's folder, agent id and title, start time, and,
when saved, the agent's own resumable session id, the last 64 KiB of scrollback and the reason.
The file is `<Orvlet data folder>/terminal/agent-pane-restore.json` (folder 0700, file 0600, at
most 32 records, written atomically). A pane whose agent exits removes its record.

Records are saved (scrollback and session id refreshed):

- when a pane starts and every 30 seconds while agent panes run;
- when Main tells each window's Local Host that the system is ending: Electron's `powerMonitor`
  `shutdown` event (macOS restart, shut down and log out) and the app's `before-quit`. On
  `shutdown` Main delays the system briefly (`preventDefault`) so the Local Hosts can write, then
  quits.

### Resumable session ids

Orvlet finds the agent's own session for the pane's folder from the agent's local files; nothing is
asked of the agent and nothing leaves the Mac.

| Agent | Session found in | Resume |
|---|---|---|
| Claude Code (`claude-code`) | the newest `~/.claude/projects/<folder with / and . as ->/<uuid>.jsonl` changed after the pane started | `claude --resume <uuid>` |
| Codex (`codex`) | the newest `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` changed after the pane started whose first record is `session_meta` with this folder as `cwd` | `codex resume <id>` |

Other agents have no resume adapter: they come back started fresh in their folder with a notice.
An id is accepted only if it is a plain token (`[A-Za-z0-9-]{8,64}`).

## Offer at launch

When a window opens a local project, its Local Host lists that project's restore records whose
terminal host session is no longer running (the host is gone, or it has no session with that id).
Records whose session still runs are not offered: the normal reattach brings them back. If any
remain, the terminal side pane shows **Restore coding-agent panes?** with one line per pane (agent,
folder, whether it can resume) and **Restore** / **Don't Restore**.

- **Restore** starts each pane through the existing agent launcher in its folder. A resumable pane
  runs the agent's resume command with its session id; the others start fresh. Each pane first
  shows the saved scrollback, then a line saying it was restored after the Mac restarted and either
  "Resuming <agent> session <id>." or "<agent> cannot resume a session; it started fresh." The
  restored records are removed (the new panes write their own).
- **Don't Restore** removes the offered records; nothing is started.
- An agent that is no longer installed is reported and its record removed; the others continue.

## Ownership and limits

Main owns only the OS events and forwards them (`HostMessageTypes.SystemEnding`). Each Local Host
owns its records and its panes; remote workspaces are not covered. A Mac that loses power without a
shutdown event keeps the last periodic save (at most 30 seconds old). Scrollback is stored locally
as the terminal showed it; it is the same text the terminal host already kept in memory.

## Verification

- `tests/agent-pane-restore.row1642.test.ts`: record store (atomic 0600 file, cap, exit removes),
  session-id discovery for Claude Code and Codex layouts (folder match, start-time cut-off, invalid
  ids), resume arguments, offers excluding live host sessions, decline and restore consumption.
- `tests/agent-pane-restore.row1642.electron.mjs` (simulated restart): the real desktop app with
  both keep-running settings on starts a resumable (fake `claude` writing a Claude Code-layout
  session file) and a non-resumable (fake `gemini`) agent pane; Main receives a synthetic
  `powerMonitor` `shutdown`, the app quits, the terminal host and every process it owns are killed
  (as a restart would), and the app is relaunched on the same profile: the offer appears, Restore
  resumes the Claude-layout agent with its session id in the same folder and starts the other fresh
  with a notice; a second simulation shows Don't Restore restores nothing.
- Owner step (real restart): `docs/parity-workstreams/receipts/1642-agent-pane-restore-20261020/OWNER-REBOOT.md`.

The desktop acceptance path opens Settings, All settings, Coding agents. On
macOS it must run against an unmodified packaged app as well as a source build.
The test may end only processes belonging to its disposable profile. A synthetic
shutdown exercises the app event and relaunch. It leaves the OS reboot check open.
