# Parallel tool calls

When one model response contains several tool calls, the agent runtime runs the independent,
read-only ones at the same time. This works the same with every provider: it depends only on the
tool calls in the response, not on a provider feature.

## Behavior

- The runtime classifies each call from its registered tool (`scheduleTools` in
  `apps/orvlet-cli/packages/core/src/runtime/methods/tools.ts`): a call may run alongside others
  when its tool is not destructive and is `concurrentSafe`, or is read-only with side-effect scope
  `none`. Read, Grep, Glob and the other built-in read tools qualify; Bash, Write, Edit and other
  changing tools do not.
- `ToolScheduler` (`core/src/tool/scheduler.ts`) keeps the model's order and groups neighbouring
  parallel-safe calls, up to `maxConcurrency` (default 10) per group. A call that is not
  parallel-safe ends the current group and runs alone. The groups run one after another.
- The executor runs a group with `Promise.all` (`core/src/tool/executor/batch-runner.ts`). Each call
  still goes through the offered-tool gate, hooks, permission checks and approvals on its own.
- Results are returned to the model in the order of the calls, whatever order they finished in.
- A result that stops the turn cancels the calls of later groups; calls in the same group have
  already started.

## Verification

- `apps/orvlet-cli/packages/core/test/parallel-read-tools.test.ts`: two slow read calls (Read and
  Grep, with the built-in tools' own metadata and the runtime's own classification) overlap in time
  and finish in about one delay; three reads take about one delay; a Write between reads runs alone
  and splits the reads into groups before and after it; two Bash calls never overlap.
- Row 2420 (skill, memory and history lookups): `Skill`, `MemoryRecall`, `SearchSessions` and
  `ReadSessionContext` in one response form one parallel group (all are `concurrentSafe`); with
  delays of 300, 200, 100 and 20 ms they finish in reverse order within about the longest delay, and the
  results still come back in request order. `MemoryRetain` (changes memory) runs alone between reads.
  Executed: the same test file, 6 pass. Not run: a real model emitting such a response.
