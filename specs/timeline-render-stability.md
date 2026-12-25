# Timeline render stability while streaming

Found by the render profiling harness (`specs/render-profiling-harness.md`, row 2254): in the 120-turn
`long-transcript` scenario every streaming commit re-rendered about 109 finished turns (about 1,200
`TurnRow` renders over 11 commits), so long chats got slower as they streamed.

## Product rule

- While one turn streams, only that turn (and any turn whose own data changed) re-renders. A finished
  turn's `ConversationTurnGroup` must receive referentially equal props between streaming commits.
- Behavior is unchanged: the edit-scope data (`laterTurns`: how many turns follow, file changes, running,
  rewind blocked, can keep copy) keeps the same values. A turn's entry is replaced only when one of those
  values changes (for example the last turn finishing clears `running` for earlier turns).

## State ownership

`ConversationTimeline` owns `laterTurnsByTurnId`. `computeLaterTurns` still builds a fresh map each time;
`reuseLaterTurns(previous, next)` (`packages/ui/src/v4/editScope.ts`) then swaps in the previous entry
object for every turn whose values are equal. Cause: `computeLaterTurns` created a new object per turn on
every rows change, which defeated `memo(ConversationTurnGroup)`.

## Acceptance scenario

`pnpm --filter @orvlet/ui perf:render -- --scenario long-transcript` re-renders no finished turn per
streaming commit; the `TurnRow` Profiler count is then about 1-5 per commit, all from the streaming turn (its
async highlight updates). Per-commit counts of other turns are in the `--json` output as `oldTurnRendersPerCommit`. The
completing commit also re-renders the older mounted turns once, because the "later turn running" scope
changed. `packages/ui/test/timelineRenderStability.test.ts` fails if older turns re-render while streaming.
