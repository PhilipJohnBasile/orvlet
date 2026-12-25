# Citing the earlier tasks a reply drew on

Row 1873. Extends row 37 (searching all tasks) and the memory features of
`specs/agent-memory.md`, `specs/memory-auto-recall.md` and `specs/session-search.md`.

When a turn used earlier tasks of the same project, its footer lists them under **Earlier tasks
used**, next to the web **Sources** footer. Each cited task has a title that opens it and a
**Delete task** option; the list is built only from what the turn actually did.

## What counts as using an earlier task

`collectPastTaskCitations` (`packages/ui/src/v4/pastTaskCitations.ts`, pure) reads the finished
turn's rows:

| Row | Cited tasks | Label |
| --- | --- | --- |
| `SearchSessions` result | every task the search returned (with its title) | found by search |
| `ReadSessionContext` that succeeded | the task it read (`sessionId` of the call) | read |
| `MemoryRecall` result | the `task="…"` attribute of each `<recalled_memory>` block | memory from |
| `memoryRecalled` marker (automatic recall) | `sourceTasks`: the task that wrote each recalled memory | memory from |

A task is cited once, with every label that applies; the current task is never cited; a failed
tool call cites nothing; at most 24 tasks are collected. A memory the user wrote has no source
task, so nothing is cited for it. The task title comes from the search or read result; without
one the list says "Earlier task <id>".

`sourceTasks` is new on the `memory_recalled` event payload and on the `memoryRecalled` timeline
marker (the task id per recalled memory, `null` for a memory without a source task). Older events
and agents omit it.

## Open and delete

- **Open** switches the pane to the cited task, the same navigation a fork link uses.
- **Delete task** asks the usual confirmation ("Delete task ...?"), deletes the task through the
  workspace's task service (the Host removes the task, its stored data and the memories that came
  only from it, `specs/memory-review-corrections.md` "Deleting a source task"), removes it from the
  renderer's caches and shows "Deleted: <title>" in its place. A failure shows the same toast as the
  task list. A cited task of a remote workspace is deleted through that workspace's services.
- The list shows four tasks and "+N more".

## Verification

- `packages/ui/test/pastTaskCitations.test.ts`: the collector (search, read, memory recall,
  automatic recall, de-duplication, the current task, failed calls) and the list: titles, labels,
  Open, and Delete after confirmation sending `deleteTask` for the right workspace and replacing
  the entry.
- `apps/orvlet-cli/packages/bootstrap/test/v4-memory-cross-session-recall.test.ts`: the automatic
  recall marker carries the task that wrote the recalled memory.
