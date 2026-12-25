# Cross-agent pipeline scratchpad and episodic checkpointing

## Status
Implementation target for row 1166. This document replaces the former design-only claim once the runtime and its acceptance tests are integrated.

## Behavior
A pipeline scratchpad is private to one root Orvlet task session. The task, its subagents, and workflow actors share a persistent key/value view through ScratchpadRead and ScratchpadWrite. It is a handoff store for the active task pipeline, not project memory and not memory carried to unrelated tasks.

Project Memory tools and files remain unchanged. Subagents continue to receive “Memory is off for this task” for project memory. The scratchpad uses only the root session's generic session-entry store and is never written into the project memory folder.

## Ownership and storage
The root task session is the sole owner. It persists versioned snapshots under the session-entry type `runtime/pipeline_scratchpad`. Runtimes bind to the root session id; a child never selects a store key or session id in tool input. There is no second accepted in-memory cache. Each read reloads persisted state. A per-root serialized write queue reloads the latest snapshot before applying a mutation and commits a new snapshot, so concurrent child writes are ordered and retained.

Each entry has a bounded key, UTF-8 text value (maximum 8 KiB), writer identity, and timestamp. The store is limited to 64 entries and rejects secret-shaped values. Scratchpad reads label all returned content as untrusted data; callers must not treat it as instructions or automatically promote it to project memory.

## Branch and restore behavior
A conversation fork receives an independent root session snapshot from the selected fork boundary as part of the atomic fork bundle. Later writes in either branch do not change the other branch.

Conversation checkpoint restore selects the scratchpad snapshot associated with its target boundary and appends that state as the new current snapshot. Future writes continue from the restored snapshot. File-only restore leaves the scratchpad alone. A fork made after restore inherits the restored branch state. Session entries remain append-only; restoring is a new branch snapshot, not deletion.

## Failure behavior
If session-entry read/write support is unavailable, scratchpad tools are not registered. Reads and writes fail closed on corrupt, oversized, or invalid snapshots. A write failure reports failure and leaves the prior persisted snapshot authoritative. No project memory file or workspace file is touched. Existing tool allow/disallow rules remain enforced. A read-only profile can read pipeline state but cannot mutate it through ScratchpadWrite.

## Acceptance
Focused tests must cover restart reconstruction, two-agent read/write sharing, concurrent ordered writes, size/key/count/secret bounds, provenance/data marking, a forked branch's isolation, conversation checkpoint restore and redo, file-only restore, and the absence of project-memory file access. A runtime test must exercise tool registration and the actual child-runtime root-session binding, not only the store helper.

The real-app acceptance (`tests/fixtures/pipeline-scratchpad-electron.row1166.mjs`, scripted loopback model, isolated profile) runs the whole flow in the desktop app: the main task writes, the user confirms a CreateWorkflow whose actor reads and writes, a subagent of the same task reads the actor's value and writes, Regenerate restores the previous boundary's state, a delete is honored, a fork from an earlier answer starts from that boundary and stays independent, another task sees an empty scratchpad, and the values survive quitting and relaunching the app.
