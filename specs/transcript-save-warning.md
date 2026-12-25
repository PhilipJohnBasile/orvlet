# Transcript save warning

## Goal

A task's messages are only safe once they are on disk. When writing a message or message part fails
(for example the disk is full) or the environment gives the agent no session store at all, the task
shows a persistent warning. Messages are never lost silently, and a log line alone is not enough.

## Product rule

- The first failed transcript write of a task sets the task's **transcript save state** to `failed`.
  A task with no session store (saving turned off by the environment) is `disabled`. Temporary chats
  are never `disabled`: they are intentionally unsaved and already show the temporary-chat banner.
- The state is sticky. A later successful write does not clear it, because the earlier messages are
  still missing from disk. It lasts until the task's agent runtime is closed. A `failed` state is not
  replaced by `disabled`, and repeated failures keep the first reason and time.
- **A failed write does not block the conversation (row 2602).** The real runtime keeps the failed
  write in an ordered backlog (`transcript-write-queue.ts`), with every later message and part behind
  it, and retries with exponential backoff (0.5 s doubling to 30 s). The call that made the write
  resolves; the warning is published once for the incident. When the store recovers, the backlog
  drains in order, so a message always lands before its parts. A later failure after the backlog
  drained is a new incident and warns again. One runtime's backlog is independent of every other
  conversation's, so a conversation that repeatedly fails to save never blocks a newer one.
  A runtime without the queue (an older host, a test double) still fails the write itself.
- On runtime close the retry loop stops; a still-pending backlog is not saved and the sticky warning
  remains the record of it.
- The warning names the problem in plain English, shows the short system reason when there is one,
  and tells the user the conversation may not be available after restart. It has no button that
  discards or hides it.

## State ownership

- Owner: the CLI agent runtime (`apps/orvlet-cli/packages/core/src/runtime/methods/transcript-save-state.ts`).
  It holds the state in memory and publishes the memory-only `transcript_save_changed` session event
  once per transition.
- Projection: the v4 projection turns the event into `snapshot.transcriptSave`
  (`{ state: "failed" | "disabled", since, reason? }`, `null` by default) and a `state.updated` patch.
  Older snapshots and hosts omit the field, which reads as `null`.
- Renderer: `TranscriptSaveWarning` in the task view shows the warning from the snapshot only. It
  keeps no state of its own, so it cannot disagree with the agent.
- The event is not an activity event: it does not touch the task's updated time.

## Acceptance scenario

1. Open a task whose session store rejects writes (injected failing store, disk full).
2. Send a message. The write fails; the runtime keeps it (and the parts behind it) in the retry
   backlog and publishes `transcript_save_changed` with `state: "failed"` and the system reason once,
   even if more writes fail. The conversation continues; the backlog drains when the store recovers.
3. The task view shows the warning (`role="alert"`, `data-transcript-save-state="failed"`) above the
   composer and keeps showing it after later successful turns.
4. A runtime without a session store reports `disabled`; a temporary chat reports nothing.

## Executed

`tests/chat-history-resilience.row2602.test.ts` (2026-11-02): a store that fails twice
queues the message and its part, emits one warning, retries after 500 ms and then 1,000 ms, and
writes `message` before `part` when it recovers; a second runtime with a healthy store saves a newer
conversation immediately while the first runtime still has one unsaved message; a real
`SqliteSessionStore` saves and loads 20,000 messages with 20,000 parts (about 10 s) without a stack
error. 3/3 pass.

`tests/transcript-save-full-disk.row1923.test.ts` was updated for the backlog: on a real 128 MiB
HFS+ RAM volume filled to 0 KiB free, the real store rejects the message and its part, both wait in
order, one `transcript_save_changed` warns, freeing the volume and flushing drains both rows in
order, and the state stays `failed`. 1/1 pass.

`tests/transcript-save-full-disk.row1923.test.ts` (2026-11-02) mounts a real 128 MiB HFS+
RAM volume, opens the real `SqliteSessionStore` on it, saves one message and one part while the
volume has room, then fills the volume with a 130,379,776-byte filler until `df` reports 0 KiB free
(127,372 KiB before). The next real message and part writes fail with `database or disk is full`; the
real `persistMessage`/`persistPart` publish exactly one `transcript_save_changed` with
`state: "failed"` and that reason, and the real `ProductProjection` turns it into
`snapshot.transcriptSave`. Removing the filler lets later message and part writes succeed; the state
stays `failed`, no second event is published, and neither failed row is in the database. 1/1 pass.

`packages/ui/test/transcriptSaveWarning.test.tsx` mounts the same projection shape in the task view:
`role="alert"`, `data-transcript-save-state="failed"`, the system reason, no button; the `disabled`
state (a runtime with no session store) renders its own line. 2/2 pass. The existing
`apps/orvlet-cli/packages/core/test/transcript-save-state.test.ts` covers the disabled transition and
the temporary-chat silence (4/4).

## Not proven here

No Electron window was driven for this row: the real store, runtime publisher, projection and
renderer component are exercised separately, not as one packaged app process. A runtime with no
session store is still reached only by constructing a host without one; the shipped desktop app
always opens a store. Other persistence paths (task index, session rows, attachments) are not
covered by the full-disk run.
