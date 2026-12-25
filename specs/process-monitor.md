# Agent process monitor (ledger row 3190)

Settings > Advanced > Diagnostics > **Task processes** lists the programs that tasks and terminals started on this Mac.

- `ITerminalService.listProcesses` (Host, `packages/services/src/terminal/taskProcessMonitor.ts`) runs
  `ps -axwwE -o pid=,ppid=,pcpu=,rss=,lstart=,command=` and keeps the rows whose environment carries the task
  id (`ORVLET_SESSION_ID`, set by the Bash tool), their descendants, and descendants of each terminal's shell.
  Commands are masked (`maskSecretsForDisplay`) and cut at the environment; the environment is never returned.
  CPU and memory of the last 60 samples are kept per process (pid plus start time), sampled while the card polls
  (every 3 s while it is open); nothing is sampled in the background.
- `stopProcess` re-reads the list and signals only a process that is listed with the same pid and start time. The
  card asks before **Stop** (SIGTERM); **Force stop** (SIGKILL) appears only 5 s after a Stop that left the program
  running and asks again.
- macOS limit: `ps -E` hides the environment of Apple-signed programs, so attribution by environment covers
  programs such as `node` and what they start, not an Apple tool started directly.

## Not run
Terminal-owned programs, Force stop and the remote-shell stub in a real app.
