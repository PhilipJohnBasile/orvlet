# rooms contract

`IRoomService` (channel `rooms`) is the only way into the module. Invariants the types do not express
(full behaviour: `specs/model-rooms.md`):

- **One owner.** `RoomEngine` on the Local Host owns every room snapshot and is the only writer of
  `<data root>/rooms/v1/<roomId>.json`. The renderer projects `onDidChangeRoom` snapshots and
  `onDidStreamRoom` text; it keeps no transcript of its own.
- **One request in flight per room.** A run token identifies the current run loop; Stop, Delete, a
  newer run and Host disposal invalidate it and abort its request. Results, deltas and approvals of a
  stale token are dropped.
- **Settings only from the user.** Nothing a model writes changes a room's configuration, tools or
  permission mode. The only markers read from model text are `@Name`, `[yield]`, `NEXT:`/`DONE:`
  (moderator), `VERDICT:` (judge) and a final `CONSENSUS` line.
- **Tools** are off unless the user turns on read-only tools for a project room; the agent process
  enforces the allowlist and runs them in "Ask before changes" at most.
- **Local lane.** Requests of models served from this Mac or the local network run one at a time
  across all rooms.
- **Quit.** `disposeAllAndWait` stops every running room (`app-quit`) and waits for the files.

- External text-only participants reuse ordinary task creation, CommandInbox input admission and
  exact task terminal outcomes. RoomEngine still owns run tokens and discards stale results.
