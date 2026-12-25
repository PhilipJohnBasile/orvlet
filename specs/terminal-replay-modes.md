# Terminal replay (row 2088)

An ordinary workspace terminal (not an agent pane or handoff) keeps what it printed, so a reopened
terminal tab shows it above a fresh shell after the window closes or Orvlet restarts. It is on
unless **Settings → Terminal → Terminal history** is switched off (`terminalReplayAfterRestart`).

## Recording (Local Host, `terminalService`)

- Each ordinary local shell's output ring (256 KB, memory) is saved to
  `<data folder>/terminal/replay/<sha256(workspaceKey)>.json` four seconds after its output settles
  and when Main says the system is ending (`saveAgentPaneRestore`). The file is written with mode
  0600 in a 0700 folder, holds at most 8 terminals of the last 64 KB each, and **secrets are removed
  before writing** (`redactSecretText`, `redactHeaderlessKeyBodies`). Line ends are stored as CR LF.
- Closing a tab (dispose) drops its record; closing the last tab deletes the file. An empty set never
  overwrites an earlier record.
- The record is keyed by the workspace identity (`workspaceIdentity?.trim() || workspacePath`), never by
  path alone. Remote workspaces record on their own Host.

## Replay

- The next ordinary shells created for that workspace, in creation order, each get one record as
  `restored.scrollback` of `terminal.create`, written above the fresh shell's prompt.
- `terminalReplayText` (`packages/shared/src/terminal-replay.ts`) prepares it: DEC private-mode set and
  reset sequences for cursor keys and visibility, alternate screen (47, 1047, 1049), cursor save,
  mouse (1000-1006, 1015), focus reporting, bracketed paste and synchronized output are removed, so
  replay never re-enters a mode the program already left; if the record ends inside the alternate screen
  its full-screen content is dropped; an attribute reset and a dim restart marker line are appended.
  A live reattached shell (`specs/persistent-terminals.md`) keeps its own scrollback untouched.

## Executed
- `pnpm exec tsx --tsconfig packages/shared/tsconfig.json --test packages/shared/test/terminal-replay.row2088.test.ts` (4 pass)
- `cd packages/services && pnpm exec tsx --test test/terminalReplay.row2088.test.ts test/terminalAgents.test.ts` (7 pass)
- Real Electron: `tests/fixtures/terminal-replay-real-app.row2088.mjs` (see the row 2088 receipt).

## Not run
- Remote (SSH or Docker) workspaces were not exercised; they use the same service on their Host.
