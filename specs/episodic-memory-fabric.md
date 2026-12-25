# Cross-agent memory fabric with episodic checkpointing

> **Status: implementation candidate; full runtime acceptance pending.** The removed simulation
> remains historical. The existing session-backed scratchpad is reused below; project memory
> remains closed to pipeline children. Source tests do not qualify native or real-model behavior.

## What was asked

A persisted memory store that the agents of one pipeline (the main task, its subagents and workflow
actors) can all read and write, that can be branched and checkpointed with the work, and that is
wired to the runtime.

## Why project memory is not that store

Project memory (`specs/agent-memory.md`) is deliberately closed to subagents and workflow actors
("Memory is off for this task"), and opening it would break guarantees that spec makes:

- **One owner per task, user-visible changes.** Every memory change of a task is shown as a
  conversation marker with Undo in that task, and pinning asks the user in that task. A subagent or
  workflow actor has no conversation of its own where the user sees or undoes the change; its
  writes would be silent changes to a folder that every later task of the project loads.
- **Provenance.** Memory records who wrote a memory (user, model) and which task. Model-authored
  prompts of child agents (and untrusted content they read) would become durable project facts
  without the review the main task gets. The prompt-injection and untrusted-content rules
  (`specs/prompt-injection-warnings.md`) treat that content as data; writing it into memory that is
  loaded into every future request turns data into standing instructions.
- **Concurrency.** The index (`MEMORY.md`), `.memory-state.json` and the undo journal are rewritten
  by the file store of one runtime at a time. Several runtimes of a pipeline writing the same folder
  concurrently would lose index lines and usage updates; the store has no cross-runtime lock and
  adding one would serialize every pipeline on the memory folder.
- **Branching.** Memory is project state outside the conversation: conversation checkpoints, forks
  and rewinds (`specs/checkpoints.md`) restore messages and workspace files, not the memory folder.
  A branchable store therefore cannot be the project memory folder without making every fork and
  rewind also rewrite memory that other tasks already rely on.

## Design that would fit

A **pipeline scratchpad**, separate from project memory:

- **Owner:** the root task's runtime (one owner). Entries are stored as session entries of the root
  task (`runtime/pipeline_scratchpad`), so they follow that task's fork, rewind and checkpoint
  restore exactly like the rest of its session state; a fork gets a copy, a rewind drops entries
  written after the rewind point.
- **Access:** two tools offered to the main task, its subagents and its workflow actors,
  `ScratchpadRead` (list or get by key) and `ScratchpadWrite` (put or delete a key, at most 64
  entries of 8 KB). Child runtimes route calls to the root runtime through the existing
  parent-child ports (like `SendMessage` to the coordinator), so there is one writer and writes are
  ordered by the root's command queue.
- **Provenance and data rules:** each entry records the writing agent (main, subagent id, actor id)
  and the time; reads return entries as data blocks marked with their writer, never as instructions.
  Nothing is written to project memory; promoting an entry to memory is an explicit MemoryRetain by
  the main task, with the usual marker and Undo.
- **Checkpoints:** a scratchpad snapshot id is stored with each conversation checkpoint; restoring
  the checkpoint restores the snapshot.

## Verification (for the design above)

- Runtime tests with a scripted model: a subagent and a workflow actor write keys that the main task
  and the other agents read; a fork keeps its own copy; a rewind drops later writes; a checkpoint
  restore brings back the snapshot; concurrent writes from two actors are ordered and none is lost;
  nothing appears in the project memory folder.

## Session-backed implementation contract (lane 1, row 1166)

The existing root-session scratchpad owns its append-only state through SessionStorePort.
There is no project-memory write, second loader or transcript-derived memory cache. Existing
ScratchpadRead and ScratchpadWrite entries are registered through the normal runtime tool
owner, with the same allow/deny lists, read-only profiles and tool permission admission.
Temporary tasks do not acquire durable scratchpad tools. Pipeline children use their existing
parent session relationship and the registered root owner; a missing owner, replaced owner,
changed branch generation or foreign session relationship refuses access. A conversation fork
becomes its own root; equal filesystem paths never establish pipeline membership.

A checkpoint is a bounded, runtime-validated reference containing the owning root session ID,
immutable snapshot ID and revision. It carries no text. Restoring resolves that reference from
the same session's persisted entries and validates its exact revision before appending a new
state. Foreign roots, unknown/deleted snapshots, changed revisions, malformed references or
saved rows, and invalid time boundaries fail before mutation. Legacy valid version-1 rows
remain readable without rewriting them; their session-entry owner is authoritative. Snapshot
objects returned by reads cannot be used to inject arbitrary values: restoreSnapshot verifies
that they describe an existing owned snapshot. An explicitly owned initial checkpoint restores
the empty state. Fork records carry the child's owner and retain their source snapshot ID as
provenance, never as authority to read the parent. Writes remain serialized by the existing root
scratchpad operation queue, separate from CommandInbox admission; no command ordering changes.

Checkpoint/fork integration must fail visibly when its exact scratchpad boundary cannot be
established; timestamps do not authorize a foreign snapshot or silently invent a historical
state. Persistence failure leaves prior state unchanged. Reads return writer-labelled untrusted
data through the existing tool result, never standing instructions. No scratchpad values or
keys are newly logged. Existing 64-entry, 8 KiB UTF-8, writer and secret limits apply to cold
reopen and restore as well as writes. Full row qualification still requires normal cross-agent
and workflow use, fork/rewind/checkpoint behavior, and the applicable real-app/model review.


### Candidate coverage and remaining wiring

The candidate offers explicit `ScratchpadRead` `checkpoint` and root-only `ScratchpadWrite`
`restore_checkpoint` actions through existing tool execution. Operation-local cancellation and
branch-generation admission are rechecked after storage awaits and before persistence. An
intermediate pipeline ancestor must still exist, retain its persisted parent and child task type,
and remain the same registered runtime; a nested actor cannot inherit a reparented capability.
Write-only allowlists permit internal state reads without exposing the read tool.

This candidate does **not** attach references to conversation checkpoints or add scratchpad entries
to the atomic conversation-fork bundle. The existing timestamp snapshot/fork helper is storage
infrastructure, not evidence that those normal user flows copy or restore scratchpad state.
That remaining integration needs an exact durable conversation-boundary reference, failure
compensation with the existing restore owner, and normal workflow construction acceptance.
Until those paths and the real runtime gate qualify, row 1166 remains Partial.

## Bounded row1166 boundary and persistence candidate

This candidate captures a validated content-free scratchpad checkpoint reference in the stable
completed-turn anchor before TurnComplete publication. It reuses the registered root runtime
owner and operation queue, ignores tool allowlist visibility only for this internal maintenance
read, and checks branch/owner lifetime before and after storage awaits. Child task boundaries do
not acquire another scratchpad owner. Explicit empty references differ from absent legacy metadata.

SessionStorePort gains an optional commitConversationBranchBundle operation. The owning runtime
prepares a new branch and immutable same-session scratchpad/redo entries; the adapter atomically
compares the complete prior revert, ordered persisted message IDs and exact guarded entry sets,
then writes the branch and entries. It refuses foreign IDs, changed admission, reused immutable
entry IDs, malformed input and non-JSON state. Its SQLite transaction has no awaited work inside
it. Storage failure rolls back every write. Existing tool/CommandInbox/Host admission and the
root scratchpad queue remain the authorities; this storage operation grants no tool permission.

This bounded candidate does not yet route normal fork, edit/retry, checkpoint apply or redo
through the new contract. Those consumers must resolve/remap exact historical references,
prepare target/prior states through the existing root queue, and preserve workspace-file
compensation and post-commit failure reporting. File-only restore stays unchanged. Legacy
missing metadata is not interpreted as empty. Full row1166 remains Partial; actual normal
fork/restore/redo, app restart and authorized cross-agent/workflow model acceptance are pending.


### Exact scratchpad consumer transitions (row 1166 successor)

The registered runtime root remains the sole scratchpad owner. Normal fork copies every retained immutable completed-turn reference into child-owned immutable snapshots and rewrites copied anchors; its final copied boundary determines child current state. Selection side chats inherit no scratchpad authority. Preparation and atomic fork commit share the existing root queue.

Checkpoint apply and edit/retry rewind select the exact completed-turn reference of the kept branch, with an explicit initial empty checkpoint for an empty branch. Missing legacy references are unavailable when saved scratchpad history exists; absence is never substituted with the latest or a timestamp-selected state. A legacy conversation with no scratchpad history may keep its absent boundary without fabricating a snapshot.

Same-session transitions hold the existing root queue through preparation and atomic branch/scratchpad/redo persistence. Restore records retain both exact prior and target scratchpad references. Redo uses the saved prior reference, including after cold reopen. Storage compare-and-swap validates the prior branch, ordered transcript and both immutable entry sets. No second queue or cache owns scratchpad state.

Workspace writes retain their existing compensation before the durable conversation transaction. After commit, generation advances immediately and projection/event failures are surfaced as committed-state failures; workspace writes are not compensated against an already committed branch. Files-only and within-turn step restores do not transition scratchpad state. Tool visibility does not grant maintenance access: internal transitions require the registered root, current branch and session ownership, and retain ordinary Host command and approval admission. Actual Electron UI, remote identity and restart acceptance remain separate gates.

The optional public atomic fork scratchpad source guard compares the exact parent branch and immutable scratchpad entry set within the existing fork transaction, after idempotent command replay admission and before creating the child. Child references must resolve to bundled child-owned entries, or be explicit empty references. A stale source fails without child persistence.

Verified legacy absence is preserved: when a retained legacy boundary is missing and the guarded scratchpad entry set is empty, the owner may commit the conversation branch and redo record with no scratchpad row or reference. The public branch bundle marks this exact legacy-absence case; storage rejects that flag if any scratchpad history exists. Initial explicit empty boundaries still create a normal exact transition. Legacy absence cannot be used to select current or timestamp state, and redo lacking an exact reference becomes unavailable if later scratchpad history exists.
