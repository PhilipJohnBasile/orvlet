# Stop

## Goal

Stop always ends the running task promptly, whatever it is doing, and gives the composer back. It
never depends on the model server, the tool or the network cooperating.

## Entry points

- The conversation's Stop button and Escape in the focused conversation.
  When selection actions are visible, the first Escape dismisses them and keeps the task running.
  The next Escape follows normal Stop rules.
- The Agents page's Stop (⌘. / Ctrl+.), see `agent-manager.md`.

Both send the same v4 `stop` command with `expectedForegroundExecutionId` taken from the
conversation's `control.activeWorks`. Stop is offered only while `control.canStop` is true.

## Path

1. Renderer → Local Host → agent process: one `v4/command` of type `stop` over stdio.
2. Agent stdio transport: ordinary requests are handled one after another. The `stop` command is
   dispatched the moment it arrives. It does not wait for earlier requests to finish or to start,
   because an earlier request (for example a commit message generation or a connectivity test) can be
   waiting for a busy local model server with a single slot, and every request queued behind it
   would otherwise hold Stop until the Host's request timeout. `workspace/cancelGenerateText` (the
   cancel of a commit message or other side text generation) is dispatched the same way. When it
   arrives before the generation it names has started (because that generation is itself queued
   behind a hanging request), the agent remembers the cancel for that `operationId` and the
   generation ends with a cancellation error as soon as it starts, without contacting the model.
   Remembered cancels are bounded (256, oldest dropped first) and expire after 5 minutes. Legacy
   `session/stop` keeps its earlier rule: it starts after every earlier request has started.
3. CommandInbox: `stop` is admitted through the same per-session gate as every other command, so
   admission ordering, duplicate detection and the stale-run guard are unchanged.
4. Runtime: `stopActiveForegroundExecution` aborts the foreground execution only when its id matches
   `expectedForegroundExecutionId`; a mismatch or an idle runtime is a `noop`
   (`guard.stopTargetChanged`) so a late Stop never ends work the user has not seen. A Stop that
   arrives while the same execution is already stopping is also a `noop`.
5. The abort signal reaches every part of the run: the model request and its stream reader (the HTTP
   connection is closed), the request admission wait for a local endpoint, retry sleeps, tool
   execution (the command's process group is terminated), pending approvals and questions,
   subagents, compaction and goal continuation. Side requests of the same task, such as title
   generation, never hold the run open.
6. The turn is recorded as cancelled, the queue is held if it has items, an active goal is paused,
   and the conversation projection returns to an idle, stoppable-false state.

## Feedback

- `control.stopState` (`idle` | `stoppable` | `stopping`) is the projection's stop state, validated by
  the v4 snapshot schema. While it is `stopping`, the composer's Stop button and the Agents page show
  a spinner and "Stopping…". `stopping` means the runtime accepted the Stop and aborted the run; it never
  means the run has stopped. Only the turn's end (`turn_complete` or `turn_error`) says that.
- Source of `stopping`: when the runtime accepts a `stop` command (`stopActiveForegroundExecution`
  returns `stopped`), it appends one `turn_stop_requested` session event with the stopped
  `foregroundExecutionId`, before it aborts the run. Only the v4 `stop` command asks for this event;
  internal preemptions (send queued now, steering, the sleep watchdog, protocol shutdown) do not.
  A refused, mismatched or idle stop (`noop`, `guard.stopTargetChanged`) appends nothing. The command's
  acknowledgement waits for the recording attempt. The runtime initiates the append before it
  signals cancellation. It does not wait for storage or event sinks before aborting. The command
  starts the queue hold and active goal pause before waiting for either write or the Stop record. A slow
  event sink cannot allow a queued turn or a goal continuation to start during this wait.
  Publish the paused goal as soon as its mutation completes, even if queue persistence is pending.
  An append failure is logged, and cancellation still takes effect.
- The projection sets `stopState: "stopping"` for `turn_stop_requested` only while the conversation is
  stoppable (`control.canStop`) and one of `control.activeWorks` carries the same
  `foregroundExecutionId`. Otherwise the event is ignored, so a late or reordered event never marks a
  turn that already ended, or a later run, as stopping. A manual compact started through
  the runtime carries its own foreground execution id through the normal turn and compaction
  lifecycle. Its Stop uses the same projected feedback and stale-run checks as a message.
  An automatic compaction or goal verification that continues the same execution must preserve its existing stop. A new verifier with a different execution ID is stoppable independently. `turn_complete` and `turn_error` set
  `stopState: "idle"`; a new turn's `turn_started` sets `stoppable`. A stale `stopping` therefore cannot
  outlive the run it was recorded for.
- Routing and reconnection: the event goes through the ordinary session event path (event store, the
  v4 gateway, the conversation publisher), so every window and every reconnect or reload reads the same
  `stopping` from the snapshot of the task's owning Local Host; nothing is window-local. A rehydrated
  projection replays the event in order and applies the same guard.
- Persistence: `turn_stop_requested` is memory only (`cold-event-memory-policy.ts`). A stop request is
  meaningless once the agent process is gone: after a restart the turn is rebuilt from the transcript as
  Stopped or interrupted (below), never as stopping.
- The stop fails: a thrown dispatch or a refused acknowledgement (anything but accepted, duplicate or
  `noop`) means no `turn_stop_requested` was recorded, so the projection stays `stoppable`. The
  conversation shows one warning toast with the acknowledgement's message, or "Couldn't stop the
  current response". Nothing is retried automatically.
- Local request flag: from the click until the projection reports `stopping`, the conversation keeps a
  short-lived local flag so the button shows "Stopping…" at once. The flag is cleared as soon as the
  projection reports `stopping` (the projection owns the state from then on), and also when
  `control.canStop` turns false, when the acknowledgement is refused or a `noop`, when the dispatch
  throws, when the foreground execution changes or when the user switches conversation. It never
  outlives the run it was pressed for. Against a CLI that does not write `stopping` the flag keeps the
  earlier behaviour and lasts until `canStop` turns false. The composer stays pressable (a second Stop for
  the same execution is a `noop`). The Agents page disables its button and keeps its spinner
  through an accepted acknowledgement until the leased snapshot reflects the stop or the task
  changes. Failed and refused requests must allow retry. A late reply cannot affect another run.

## After a restart

A new agent process rebuilds a conversation from the stored transcript
(`transcript-hydration.ts`), so what Stop and a killed process leave behind must be stored:

- A tool call ended by Stop is stored as an error part with `metadata.cancelled: true`. After a
  restart its row is **Stopped** (`cancelled`), not Failed, and its turn is interrupted
  (`completedInterrupted`, shown as "Stopped" instead of "Worked for …").
- A turn that was running when the process was killed (waiting for the model, streaming, or running
  a tool) has no completed assistant message or has a pending/running tool part; after a restart it
  is interrupted, never completed, and the conversation is not running.
- Such a turn (but not one ended by Stop) also shows the Interrupted banner with Resume turn and Discard
  (`specs/interrupted-turns.md`).

## Budget

From the moment the agent receives `stop` until the conversation is idle again: under 2 seconds in
each of these cases, with no process of the run left behind:

- the model server accepted the request and never sends a byte;
- the model server sent response headers and then nothing;
- the model streams very slowly;
- a shell command runs `sleep 600`;
- a tool approval is pending;
- a subagent waits for the model;
- the title request waits on the same single-slot server;
- a manual compaction waits for the model;
- another request on the same stdio connection is still waiting for the model.

`workspace/cancelGenerateText` is answered within the same budget while another text generation on
the same connection waits for the model, and it ends a generation that is queued behind it.

## Verification

The source Electron Stop test for row 3323 stalls a response, checks the stopped banner within
five seconds of the click and uses **Continue** for the empty queue. The next turn must include
the ordinary continuation prompt from `queued-prompts.md`. This is a UI check, separate from
the two-second runtime budget and from **Resume turn** after an interrupted process.

- `apps/orvlet-cli/packages/bootstrap/test/v4-stop.test.ts` drives the real agent over in-memory
  NDJSON against a fake OpenAI-compatible server for every case above.
- `apps/orvlet-cli/packages/bootstrap/test/workspace-cancel-generate-text.test.ts` cancels a hanging
  generation and one queued behind it against a model server that never answers.
- `apps/orvlet-cli/packages/bootstrap/test/stop-state-stopping.test.ts` checks the projection: an
  accepted stop marks the matching run `stopping`, the turn's end clears it, a rehydrated (reconnected)
  projection shows the same state, and a stale event for an ended run or another foreground execution
  is ignored. `apps/orvlet-cli/packages/core/test/stop-requested-event.test.ts` checks that only an
  accepted, recorded stop appends the event, before the abort.
- `packages/ui/test/stopFeedback.conversationLoop.test.tsx` checks the hand-over from the local flag to
  the projected state.
- `apps/orvlet-cli/packages/bootstrap/test/v4-stop-reload.test.ts` stops a turn during a tool call,
  and kills an agent process (SIGKILL) while it waits for the model and while it runs a tool, then
  rebuilds the conversation in a new agent and checks the Stopped / interrupted states.
- `tests/stop-cancellation.test.ts` covers the model adapter alone: a request that never answers, a
  response with headers only and a slow stream end within the budget and close their connection.
- Run agent tests under a process-count watchdog; they must leave no `sleep` or shell process behind.
