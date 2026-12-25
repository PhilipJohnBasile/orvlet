# tmux control mode (row 2446)

Goal: the terminal panel can attach to a running `tmux` session in control mode (`tmux -CC`), show
its window/pane layout, and tolerate a zero-sized or oversized pane, an unreadable layout or hostile
pane output without losing another pane, another window or the app window.

## Transport

`packages/services/src/terminal/tmuxControlClient.ts`:

- `TmuxControlClient` spawns `tmux [-L socket] -CC attach-session -t <name>` through a PTY in the
  Local Host (node-pty) and reads its line protocol. `ORVLET_TMUX_BINARY` chooses the binary (tmux
  is not on every PATH), `ORVLET_TMUX_SOCKET` chooses a named server. Both are test/integration
  switches; without them the client uses `tmux` and the default server.
- `TmuxControlState` applies `%session-changed`, `%layout-change`, `%window-add`, `%window-close`,
  `%output` and `%exit`. `%begin`/`%end` blocks are ignored. A line over 64 KiB is dropped and the
  next line is read normally; a chunk with no newline is bounded the same way.
- A layout goes through `parseTmuxLayout`. Valid panes are kept; zero-sized and oversized panes are
  listed as degraded with their id and reason. A wholly unreadable layout keeps the panes already
  on screen rather than blanking the window. `%window-close` removes only that window (a real tmux
  event, not a pane error).
- `%output` is decoded from tmux's octal escapes, stripped of C0/C1 controls (newline and tab stay)
  and capped at 4,000 characters per pane. Text reaches React as text, never as terminal commands.
- Nothing in `feed` throws; the last good snapshot survives a parser failure.

`ITerminalService.openTmuxControl`, `onTmuxControl`, `writeTmuxControl` and `closeTmuxControl` own
one attachment per id; the renderer's toolbar button opens `TmuxControlDialog`, which draws each
window as a proportional pane grid and each degraded pane as its own labelled box.

## Executed

- `pnpm exec tsx --test packages/services/src/terminal/tmuxControlClient.row2446.test.ts` — 8/8:
  real captured lines, hostile layout (zero + oversized), unreadable layout, hostile output,
  over-long line, window close, spawn/exit, octal/sanitise.
- `node --import tsx tests/fixtures/tmux-control-real-transport.row2446.mjs` — real tmux 3.5a server
  and `tmux -CC` attachment through node-pty; a hostile layout line left panes 0 and 1 and degraded
  panes 99 (zero-sized) and 98 (oversized); hostile pane output stayed plain text and the attachment
  stayed open.
- Real Electron: `tests/fixtures/tmux-control-real-app.row2446.mjs` (see the receipt for the run).

Limit: tmux is not installed on this Mac's PATH; the runs use the owner's bundled tmux 3.5a
(`~/.ao/runtime/tmux/0.14.2-darwin-arm64/tmux`). The hostile layout is injected by a wrapper around
that real binary, so the transport, PTY and parser are real; the malformed line stands in for a
buggy or hostile tmux.
