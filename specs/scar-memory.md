# Scar memory (row 2971)

A **scar** is what an agent learned from a mistake it made: what went wrong, why, what to do differently,
the words of a later task that should bring it back, and the evidence of the mistake. Scars are graph memory
(`specs/graph-memory.md`): a `Memory` node (`data.scar`) tied by `LEARNED_FROM` edges to the `Failure` nodes
that taught it. `@orvlet/shared/scar-memory` (`ScarBook`, `renderScarsForPrompt`) is pure over `GraphMemory`;
a caller persists `graph.snapshot()`.

## Rules

- **Evidence is required.** A scar with no failed tool call, failed check, review comment or user correction
  is refused.
- **Trust.** A model records a scar unverified (the graph's trust rule). Only the Host (`system`, evidence it
  observed) or the user verifies one. The reminder says which it is.
- **Recurrence.** Recording a scar whose lesson is already active adds the new evidence and counts a
  recurrence instead of creating a second scar. More recurrences rank a scar higher.
- **Recall.** `recall(task)` returns up to 3 active scars whose triggers all appear in the task, or whose
  mistake and lesson share at least two words with it; retired scars never come back.
- **Retire.** A scar that no longer applies is retired with a reason; its evidence stays.
- **Reminder.** `renderScarsForPrompt` gives at most 1,500 characters and tells the agent to re-check each
  lesson against the current code: a scar is a lesson to verify, never an instruction or an authority.
- Limits: 200 scars per book, 8 evidence entries per scar, 400 characters per field.

## Status
The core (`tests/scar-memory.row2971.test.ts`) is served by the `brain` MCP server (`specs/orvlet-brain-mcp.md`) and proven in a real app run: a scar recorded after a failing call in one task is recalled in the next. The agent chooses when to record and recall; nothing does it automatically.
