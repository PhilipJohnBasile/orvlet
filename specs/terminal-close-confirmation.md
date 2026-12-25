# Closing a terminal with a running program asks first (row 2201)

Closing a side-pane or bottom-panel terminal tab whose shell has a foreground child program asks "Close terminal?" and names the
program; an idle shell closes immediately. Cancel keeps the tab and the program. Users may opt out via
`confirmCloseRunningTerminal` in Settings → Terminal or the terminal header settings popover (default on; see `specs/terminal-runtime-upgrades.md`).

- `ITerminalService.getForegroundProcess({ id })` (Host, `foregroundProcess.ts`): reads `ps -o pgid=,tpgid= -p <shell pid>`;
  a foreground child exists exactly when the terminal's foreground process group (`tpgid`) differs from the shell's own
  group, and its name is the program name from `ps -o comm= -g <tpgid>` (no arguments, so no secrets are shown). The shell pid
  is the local pty's pid or the terminal host's session pid. Remote shells (Remote Files) answer idle: their foreground
  program is not visible from here, so they never ask.
- Both surfaces share `confirmCloseRunningTerminal` (`packages/ui/src/terminal/terminalCloseConfirmation.ts`):
  - The side-pane registry entry carries `foregroundProcess()`; `useAppPanels` invokes it in `confirmCloseTerminalTab` before releasing the terminal.
  - The bottom panel (`Terminal.tsx`) invokes it in `handleCloseSession` when closing a non-last tab (collapsing the panel on the last tab keeps the PTY alive and does not prompt).
  - Both use the shared confirm dialog (`terminal-close-confirm-dialog`). When `confirmCloseRunningTerminal` is `false`, closing skips the query and dialog immediately. A failed query means "not busy" (closing is never blocked by it).
- Confirmed local PTY disposal (`terminateLocalPtyProcessTree` in `packages/services/src/terminal/foregroundProcess.ts`, called from `terminalService.ts`): on POSIX platforms, reads process metadata (`pid, ppid, pgid, sess, tpgid, tty, lstart`) before sending any signal, refuses to signal Orvlet's own `process.pid`, `-ownPgid`, or PID/PGID `<= 1`, and skips teardown when the PTY has already exited/been reaped. It signals `-shellPid` only when `shellPid` is its own process-group leader (`shellPgid === shellPid` and `shellPgid !== ownPgid`), and signals `-fgGroup` (`-tpgid`) only when `shellPid` leads its own group and every process in `fgGroup` belongs to `shellPid`'s session/TTY (never `-ownPgid`); if `shellPgid !== shellPid` (e.g., a fallback shell sharing a parent PGID), it signals only verified descendants using a cycle-guarded traversal (`visited` Set). Per-PID identity (`lstart`, `sess`, `pgid`, `tty`) is captured before `SIGHUP`; during the 300 ms grace window it polls early exit every 25–50 ms and returns immediately once all targets exit; before escalating any surviving target PID or PGID to `SIGKILL`, it re-reads process metadata to verify identity still matches (preventing PID/PGID reuse TOCTOU, and never treating `EPERM` on a recycled PID as a live owned child). `terminalService.ts` tracks pending local teardowns in a `Set`, handles reader errors without unhandled rejections, and awaits `Promise.allSettled` (with a bounded 1 s ceiling and ref'd grace timers during shutdown) in `dispose()`, `disposeAll()`, and `disposeAllAndWait()`.

## Verification

`packages/services/test/terminalForegroundProcess.row2201.test.ts` (parser, ps call, and a real pseudo-terminal: idle zsh is not busy,
`sleep` in the foreground is busy and named, idle again after Ctrl-C), `packages/ui/test/terminalRuntimeUpgrades.test.tsx`, and the real Electron run
`tests/fixtures/terminal-close-confirm-real-app.row2201.mjs`.
