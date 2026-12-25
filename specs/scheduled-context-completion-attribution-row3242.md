# Scheduled context completion attribution

AutomationRepo owns scheduled run and manual claim state. The CLI session owner owns persisted
turn headers; sessions-index projects their source command identity. The task-index syncer forwards
that exact terminal identity before ready. The adapter never substitutes a volatile latest input ID.
The Host matches task, canonical workspace identity, remote route and frozen prompt command ID,
which may differ from the scheduler run ID. Interrupted turns settle as stopped.

Admission acceptance and dispatched accounting do not establish completion. A terminal run outcome
is monotonic. A manual claim has a durable run ID and release/heartbeat compare that ID; completion
of run A cannot release run B. Migration backfills only uniquely identifiable outstanding claims;
ambiguous legacy claims remain unowned rather than acquiring guessed ownership.

Restart reconciliation enumerates a bounded set of accepted outstanding operations and uses each
saved operation's original task and route. It installs the ordinary live listener before an explicit,
bounded existing-runtime history read of sourceCommandId. No prompt is replayed, no provider turn
is started, and ordinary task-index initial snapshots remain silent. Missing legacy identity,
disconnected owners, history beyond the bounded window or changed log epochs stay unresolved.
Queries never retarget a saved remote route to a new connection. Reconciliation can run again when
services are attached; the same terminal fact is idempotent.

The existing session owner, syncer generation checks and repository transactions remain the only
owners. No Main task state, global historical terminal replay, new task fallback or permission
changes are introduced. Verification covers owner projection through terminal forwarding, explicit
input/run separation, cold terminal reconciliation and delayed old-run claim release.

AutomationRepo also owns the first-success transition. In the same terminal-outcome transaction,
only an accepted operation with an effective succeeded outcome may establish an unbound stable
target. Failed/stopped first runs keep their history but release an unused provisional reservation;
other unresolved operations and explicit/legacy targets are preserved. All original revision,
incarnation, workspace and reservation fences apply before changing the schedule binding.
