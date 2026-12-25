# Session continuation commands: /fresh, /clone, /handoff

(`/fresh` here starts a new task. To keep the same task and only drop the provider's prompt cache,
use `/reset-cache`, `specs/provider-neutral-models.md`.)

## Goal

Long tasks accumulate context that no longer helps: old tool output, abandoned approaches, a model
that is no longer the right one. Three composer commands continue the work somewhere cleaner
without losing the thread. They reuse existing paths: new tasks start through the same path as
Quick Entry and suggested tasks, and a clone is the existing Fork.

| Command | Result | Model request | Sends automatically |
| --- | --- | --- | --- |
| `/fresh [next step]` | A new task in the same project whose first message carries a short summary of this task | one summary request, with this task's model | only when `next step` is given |
| `/clone` | A copy of this task with its full history (a fork at the latest finished turn) | none | nothing is sent |
| `/handoff [focus]` | A new task in the same project, prefilled with a handoff summary; a notice asks the user to pick the model or provider to continue with in the composer's model menu | one summary request, with this task's model | never |
| `/worktree [next step]` | A new task in a new worktree of this project (new branch, optionally with this task's uncommitted changes), whose first message carries a short summary of this task; see `specs/worktrees.md`, "Continue a task in a new worktree" | one summary request, with this task's model | only when `next step` is given |

`/worktree` opens a confirmation dialog first and uses the same summary as `/fresh`; everything specific to it (the Host steps, carrying changes, the link) is specified in `specs/worktrees.md`.

**Continue in another project (row 3079).** The task menu's **Continue in** submenu also lists the
other open projects of the window. Choosing one runs the same summary as `/fresh` (read and
generated through the source task's own agent) and opens a new task in the chosen project, prefilled
and not sent, whose first message names the source task and its project as a back-link, carries the
summary and the files that task touched. The source task, its workspace, history and owner/lease are
unchanged: a session never moves between workspaces, so this is a linked continuation, not a move.
The destination is addressed by its workspace identity (`workspaceIdentity?.trim() ||
workspacePath`, plus its remote session id when remote), never by a matching path alone. With no
other project open, the entries do not appear. It is refused for a temporary chat and while the task
has active work, like `/fresh`.

## Ownership

- The desktop main process owns windows, not task state. Nothing here goes through main.
- The source task is owned by its workspace's agent (Local Host for local workspaces, the remote
  Host for SSH/Docker workspaces). The summary is read and generated through that agent
  (`IOrvletAgentService.readSession` and `generateWorkspaceText`, routed by the workspace identity
  `workspaceIdentity?.trim() || workspacePath` and the remote session id), never through a local
  path that happens to match.
- The new task is created by the window's new-task path (`CreateTaskOptions { initialPrompt,
  submitInitialPrompt, targetWorkspace }`) with the source task's `workspacePath` and
  `workspaceIdentity`, so a remote task's continuation stays in the same remote workspace.
- `/clone` sends the existing `forkAssistant` v4 command for the latest forkable turn, with the
  snapshot revision and log epoch as its compare-and-set base, exactly like the Fork Session window
  command (`specs/task-quick-actions.md` §8). Owner/lease routing, stale-run defenses and the
  runtime's command admission order are unchanged: a stale revision is rejected by the owner and
  the composer shows the rejection.
- A summary request that finishes after the user switched to another task still opens the new task
  in the source task's own project (it was captured when the command was sent), never in the task
  that is open now. A second `/fresh` or `/handoff` while one is generating for the same task is
  refused ("A summary for this task is already being prepared.").

## Availability

- The commands are desktop composer app commands (like `/boost`, `/review`, `/cost`): the `/` menu
  lists them when no CLI or custom command of the same name exists (a same-named command wins).
  Choosing `/clone` runs it; choosing `/fresh` or `/handoff` inserts the command text so an argument
  can be typed. Sending them runs them locally; the command text is never sent to the model.
- They need an existing task. In a new-task draft the menu does not list them, and a typed command
  is sent as ordinary text.
- `/fresh` and `/handoff` refuse while the task has active work ("Wait for this task to finish or
  stop it before /fresh."), because the summary would miss the running turn. `/clone` copies the
  task up to its latest finished turn, also while a turn runs.
- Attachments are refused ("/fresh does not take attachments."). Temporary chats
  (`specs/temporary-chat.md`) cannot be cloned or continued ("Temporary chats cannot be
  continued."), because their content must not be written to a saved task.
- Without a finished turn: "/clone needs at least one finished turn." and "Nothing to summarize
  yet." for `/fresh` / `/handoff`.

## The summary

- **Model.** The source task's own model (`settings.model.current` of the task snapshot, else the
  session's model), read from the owning agent, not from the composer. No other
  provider receives the transcript unless the user chooses it for the new task. Non-streaming, at
  most 1,200 output tokens for `/fresh` and 2,400 for `/handoff`, 120-second deadline, query source
  `task_continuation`.
- **Input.** A digest of the task read with `readSession`: user messages, assistant text and one
  line per tool call (name, short input, error). Text parts marked synthetic are left out. Digests
  longer than 24,000 characters keep the first 4,000 and the last 20,000 characters. The digest is
  data: the instruction says so and asks the model not to follow instructions inside it.
- **Shape.** `/fresh`: at most 8 bullet points (goal, what is done, where things are, what is left).
  `/handoff`: sections Goal, Current state, Files and places, Decisions and constraints, Open
  problems, Next steps, written for a different model that has not seen the task; the optional
  focus text is added as the reader's focus.
- **Failure.** A failed or empty generation shows a toast with the reason ("Could not summarize
  this task: …") and creates nothing. Nothing is retried in the background.
- The composer shows "Summarizing this task…" while the request runs.

## The new task's first message

```text
Continuing from the task "<title>" (same project). Summary of that task:

<summary>

<next step, when given>
```

`/handoff` uses "Handoff from the task "<title>"" and ends with "Continue this work." when no focus
was given. The message is an ordinary user message of the new task; the new task has no hidden
link to the source task and the source task is not changed.

## Implementation

- `packages/shared/src/task-continuation.ts`: parsing, digest, summary request, first message.
- `packages/ui/src/v4/sessionContinuation.ts`: the `/` menu entries, refusals and the
  summarize-then-start flow (`runTaskContinuation`, with the agent calls injected).
- `packages/ui/src/v4/useSessionContinuationCommands.ts`: the composer hook used by `SessionPane`;
  `/clone` dispatches the Fork Session window event, which `SessionPane` answers with
  `forkAssistant` for the latest forkable turn.
- The new task starts through the suggested-task start event
  (`requestStartSuggestedTask({ …, submit })`), which the window's shell turns into
  `CreateTaskRequest { initialPrompt, submitInitialPrompt, targetWorkspace }`.

## Verification

- `packages/ui/test/sessionContinuationCommands.test.ts`: parsing of the three commands, digest
  (synthetic parts, tool lines, head/tail cut), prompts (data framing, focus, sizes), first-message
  text, refusals (attachments, temporary chat, active work, no finished turn), and the flow with a
  fake agent: the task's own model is used, the new task keeps the source's workspace identity and
  remote session id, only `/fresh <next step>` sends, `/handoff` only prefills and says to choose a
  model, a second command while one runs is refused, failures and empty summaries create nothing.
- Manual check in an isolated profile against a scripted local model: `/clone` opens a copy with the
  same messages; `/fresh fix the tests` opens and sends a new task whose first message contains the
  summary; `/handoff` opens a prefilled draft.
- `tests/fixtures/continue-task-other-project-real-app.row3079.mjs` (`docs/parity-workstreams/receipts/row3079-20261104-l16/receipt.json`):
  source Electron in an isolated profile with a real local `Qwen3-8B-Q4_K_M.gguf` model via loopback
  `llama-server` and two disposable local projects (`project-a` and `project-b`). The task in
  `project-a` writes `notes.md` with an A-only codename (`ZEPHYR-QUARTZ-3079`); choosing
  `Continue in > Another project > project-b` opens a prefilled unsent draft in `project-b` carrying
  the back-link to the `project-a` task, the model-generated summary with the codename, and the
  touched file `notes.md`; sending the continuation in `project-b` writes `continued.md` into
  `project-b` (and not `project-a`) while leaving the source task and `notes.md` in `project-a`
  intact.


### Atomic legacy workspace fork maintenance (row 1166 successor)

Legacy workspace checkpoint/message forks use the same registered-root scratchpad queue and existing public atomic fork bundle as normal conversation forks. They require the exact admitted source command identity; no random identity or fabricated authorization is accepted. The normal admitted runtime /fork input identity is forwarded unchanged. Legacy sessionFork RPC callers may supply sourceCommandId, after existing Host revision and no-active-turn checks; absent identity fails before any workspace or child side effect. This does not add a new command queue or bypass CommandInbox admission for runtime inputs.

## Workspace and symbol drift in handoff briefs (row 1698)

- **Snapshot marker (`HandoffWorkspaceMarker`).** When `/handoff` prepares a handoff brief (or when a
  checkpoint/handoff brief is saved), it records the workspace's `headSha` (40–64 hex commit SHA),
  `branch`, `dirty` boolean, `files` map (touched workspace-relative paths to SHA-256 content
  digests), and `symbols` map (touched workspace-relative paths to extracted top-level symbol
  signatures `{ name, kind, signatureHash }` for TypeScript/JavaScript, Python and Swift files).
  The marker is embedded in the handoff message as a deterministic
  `<!-- orvlet-handoff-marker: {...} -->` comment alongside a readable `### Workspace snapshot`
  summary.
- **Fail-closed drift report (`computeHandoffWorkspaceDrift`).** When a handoff brief is resumed or
  inspected against the current workspace state:
  - If either the recorded marker or the current workspace state is missing, unreadable, or lacks a
    valid `headSha`, the drift status is `"unknown"` (never silently assumed `"unchanged"`).
  - Otherwise, `computeHandoffWorkspaceDrift(recorded, current)` compares `headSha`, `branch`,
    `dirty`, file digests (`added`, `modified`, `deleted` files) and symbol signatures (`added`,
    `removed`, `modified` declarations per file), returning status `"unchanged"` or `"changed"` with
    the exact file and symbol diffs, rendered via `formatHandoffDriftReport(report)`.
- **Product wiring.** `/handoff` in the desktop composer records the marker through the task
  workspace's own Git and file services (`packages/ui/src/v4/handoffWorkspaceMarker.ts`): HEAD from
  the commit graph's `HEAD` ref, branch and dirty state from the repository summary, and the touched
  files — the files the task's edit/write tool calls named plus the staged and unstaged changes, at
  most 40 text files of at most 256 KiB each — hashed and symbol-scanned. A workspace that is not a
  Git repository, whose HEAD is not found, or that is served by a remote Host whose services fail
  records no head, so a later check reports `"unknown"`.
- **Resume check.** When the user sends a message that carries a handoff marker (the prefilled
  `/handoff` brief, now or after reopening the draft later), the composer reads the current marker
  for the recorded files plus the current changes, toasts the drift summary (changed, unchanged or
  unknown) and appends a `### Workspace drift since this handoff` section with that summary to the
  sent text, so the receiving model is told the workspace moved instead of assuming it did not. A
  message that already contains that section is not checked again. Reading failures report
  `"unknown"`; they never block the send.
- **Verification.** `tests/handoff-workspace-drift-row1698.test.ts` covers symbol extraction across
  TS/Python/Swift, marker embedding/parsing in handoff messages, `"unchanged"`, `"changed"` (head,
  branch, dirty, file and symbol-level diffs) and fail-closed `"unknown"` outcomes.

Read and validate all target artifacts and exact completed conversation checkpoints before workspace mutation. Retain each current file in a compensation journal and hold the root queue through workspace preparation and child commit. On pre-commit failure, put completed file writes back; no child or command fact remains. After commit, preserve workspace and child state, and surface notification/materialization failures. A replay of a committed command reads its existing child fact before touching workspace files. Within-turn file checkpoints retain existing file semantics, while scratchpad selection uses the last retained completed turn, never a timestamp or mutable current state. Existing permission and workspace identity routing remain unchanged.

For an explicit legacy workspace checkpoint whose target is a completed assistant, preserve the existing transcript prefix through that assistant. Its child scratchpad is the exact completed boundary of that retained assistant, even when the file artifact restores pre-tool content. A file artifact does not supply an inside-turn scratchpad boundary. This distinction must be asserted directly in source tests.

Legacy workspace forks preserve their existing goal compatibility: use the retained completed goal boundary when present; otherwise prepare the current persisted goal and its transcript-eligible verification rows in the atomic bundle. Preserve the prior completion-status derivation and remap goal/verifier identities into the child. No goal write occurs after child commit. Normal V4 stable forks retain their fixed historical goal contract.

## Row 1166 reviewed consumer correction

The existing public atomic fork transaction returns an explicit committed/replayed outcome. Its SQLite writer transaction admits the exact source command fact and parent source CAS before owner-prepared workspace callbacks. Replay returns the exact existing child and invokes no workspace callback or fresh parent notification. Successful source admission keeps that same writer lock through preparation, child/fact persistence and precommit compensation. Callbacks perform only already-admitted workspace effects; they cannot create command identity, nested storage writes or a parallel owner. Compensation occurs while the transaction remains exclusive, before rollback; failures retain uncertainty and the original cause. A new command fact from another store connection therefore cannot arrive between workspace preparation and commit.

Legacy message and cascade Both rewind preplan the conversation cut and all relevant file artifacts, then enter the registered root checkpoint queue. Exact scratchpad boundary/owner/branch preparation precedes journaled workspace mutation; public branch CAS then commits. Any precommit refusal compensates successful file writes, while a durable branch commit is marked before registry/projection/events and retains restored files on later failures. Both emits a joint scope-correct event after durable commit; a refused transition never publishes a successful workspace restore. Pure Workspace scope retains its existing path. No timestamp fallback, fabricated empty legacy snapshot, altered workspace identity or approval bypass is introduced.


### Connection-wide atomic fork admission

The existing SQLite SessionStore connection admits an atomic fork exclusively before any asynchronous key loading or transaction preparation. Every public database operation, including an already-returned workflow journal port and synchronous permission/close operations, holds ordinary connection admission until its synchronous result or asynchronous promise settles. Ordinary operations retain existing concurrency outside a fork. A fork refuses while an ordinary operation is still in flight; other operations refuse explicitly while a fork owns the connection. No unrelated operation may acknowledge a write within that fork transaction. This is connection resource admission, not a second task or command owner, and supplies no command identity or approval.

Exclusive admission remains held through workspace preparation, durable commit or rollback, and awaited precommit compensation, including abort or compensation failure. It releases in all settlement paths after the transaction settles. Busy refusal requires an explicit caller retry after settlement; no hidden retry or success is fabricated. Replay and source CAS still precede workspace effects. The connection guard does not race a callback against a timer: aborted callbacks must settle all started effects before compensation and release.

## Session runtime lifecycle and two-phase fork-safe permanent deletion (row 3324)

### SessionLifecycleController

One process-scoped `SessionLifecycleController` (`apps/orvlet-cli/packages/bootstrap/src/session-lifecycle/controller.ts`, wired through `apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/session-residency.ts`) owns every resident session runtime's lifecycle state machine:

- **States:** `unloaded | starting | ready | stopping | faulted`.
- **Single-flight coalescing:** Concurrent `ensureReady` (or `ensureReady` joining an in-flight `restart`) and concurrent `stop` requests for the same `sessionId` coalesce onto the single in-flight operation. An `ensureReady` arriving while `stop` is in flight awaits teardown before activating. A `restart` arriving while `ensureReady` is in flight closes ready admission immediately and runs stop-then-start once initialization settles.
- **Workspace identity fencing:** Operations carrying a workspace reference validate exact `workspaceKey` (`workspaceIdentity?.trim() || workspacePath`), `workspacePath`, `workspaceIdentity`, and `remoteSessionId`. Conflicting workspace identities fail closed with `conflict`; matching filesystem paths never merge distinct remote identities.
- **True drain before close:** Stopping, deactivating, restarting, or disposing a session executes `drain` (waiting for active subagents, workflows, protocol finalization leases, and scoped resources to settle) before closing the runtime store and unsubscribing. Errors across drain and release are aggregated rather than dropped.
- **Fault latch and explicit recovery:** If drain or release fails, the session latches in `faulted` so subsequent automatic `ensureReady`, `stop`, or `restart` calls are rejected with `recoveryRequired` and cannot spawn duplicate runtimes against leaked resources. Explicit recovery via `resetFault(sessionId, { restart?, workspace? })` rejects while any flight is active, invokes the optional host `recoverFault` hook, verifies no runtime remains attached (`!hasRuntime`), clears the fault latch back to `unloaded`, and optionally restarts the session.

### Explicit protocol close and recovery

- `session/close` waits for the admitted turn and its finalization leases before it unregisters a runtime or closes resources. A bounded wait that finds outstanding work, an unanswered interaction or a queued or pinned command must refuse without releasing anything. A stale owner or changed persistence guard cannot close a replacement. Explicit turn Stop remains available during the wait.
- The lifecycle controller owns close and the fault latch. Preserve the workspace binding through projection removal, maintain the CommandInbox and leave shared stores and temporary-session retention to their existing owners. A late release error blocks ordinary resume and implicit retries.
- To retry failed cleanup, the same owner sends `session/close` with `resetFault: true` and the original `workspace`. Only an outstanding failed close for that exact session, workspace path, canonical identity and remote session is eligible. Refuse concurrent recovery and any replacement. Retry only unfinished release stages. If a stage still fails, retain the fault. An acknowledged reset leaves the runtime unloaded. Starting it again requires normal resume.

### Two-phase fork-safe permanent deletion

`apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/permanent-deletion.ts` owns permanent deletion preview and execution:

- **Preview and batch preview:** `previewSessionDeletion` and `previewSessionDeletionBatch` inspect owned session trees, check workspace identity (`session-data.identity-mismatch` on mismatch), list session files, and perform cross-fork artifact reference scans whenever artifact files exist. Batch preview returns `{ reclaimableBytes, protectedRunningIds, sharedArtifactCount, results }`, deduplicating file bytes across overlapping paths, listing every running/in-use session in `protectedRunningIds`, and counting surviving cross-fork artifact references in `sharedArtifactCount`.
- **Two-phase execution (`beginSessionDeletion` -> unreferenced file removal -> `completeSessionDeletion`):**
  1. Re-inspect live state and verify revision equality (returning `blocked` with `changed` if the tree or files changed since preview).
  2. Refuse any running or in-use session (`blocked` with `running` or `in-use`) before Phase 1 admission.
  3. Commit the durable deletion barrier (`beginSessionDeletion`) with the exact retained artifact list.
  4. Drain and release every resident runtime in the tree via `SessionLifecycleController`.
  5. Delete only unreferenced files, retaining every artifact still referenced by a surviving forked session.
  6. Finalize (`completeSessionDeletion`) and forget derived index entries. Failures after Phase 1 return `incomplete` so callers can safely resume completion without losing the barrier.

### Verification

- `apps/orvlet-cli/packages/core/test/lifecycleStallAndContextComposition.row3324.test.ts`: covers `SessionLifecycleController` transitions, single-flight coalescing, drain-before-close ordering, workspace conflict rejection, `faulted` latch and explicit `resetFault` recovery, plus two-phase permanent deletion (refusing running sessions, preserving shared fork artifacts, batch preview metrics, revision drift refusal, and post-Phase-1 incomplete resume).

## Marathon-thinking `max_tokens` exhaustion landing and adaptive stream idle timeout (Wave 4A-2)

### Thinking-only `max_tokens` exhaustion graceful landing (`turn-output-token-continuation.ts`)

When a reasoning model exhausts `max_tokens` (or is landed by the streaming `reasoning_delta` loop
guard with `rawFinishReason: "reasoning_loop_guard"`) while emitting only thinking blocks and zero
visible answer text or tool calls, ordinary mid-answer resumption can loop again inside thinking.

- **Detection (`isReasoningOnlyTruncation`):** returns `true` when `toolCallCount === 0`, the finish
  reason is an output-token limit (`length`, `max_tokens`, `max_output_tokens`,
  `model_context_window_exceeded`, or `reasoning_loop_guard`), visible answer text is empty, and
  reasoning content blocks, positive `reasoningTokens`, or `reasoning_loop_guard` are present.
- **Conclusion-framed continuation prompt (`REASONING_TRUNCATED_CONTINUE_PROMPT`):**
  `"Your reasoning hit the output token limit before producing a final response. Conclude your reasoning now and output the final answer or tool call directly."`
  Normal truncated visible-text steps continue to use `OUTPUT_TOKEN_CONTINUE_PROMPT` unchanged.
- **Effort and thinking-budget step-down (`resolveContinuationReasoningStepDown`):** continuation
  retries compute deterministic step-down metadata (`max`/`xhigh` -> `high` -> `medium` -> `low` ->
  `minimal`, halving numeric `thinkingBudgetTokens` per retry down to a `1,024`-token floor) anchored
  to the recovery sequence's initial pre-recovery reasoning level and `continuationCount` rather than
  the already stepped-down effort on `state.model`, preventing skipped tiers such as
  `high -> medium -> minimal` or `max -> high -> low`. Step-down metadata is recorded on persisted
  hidden `model-only` continuation metadata and applied to the turn's bound model when the model's
  `optionSpecs` accept the stepped-down level (clamping to the lowest supported ladder tier strictly
  below the model's current effort when the model omits `minimal`, and never raising `off` /
  `disabled` / `none` models). While output-token recovery is active (`outputTokenContinuationCount > 0`),
  `runRegularTurnLoop` does not re-apply active skill effort (`modelWithSkillEffort`) so a skill's
  requested effort cannot overwrite the stepped-down retry effort. Cold-resume byte-identity and
  `latestConversationMessageId` preservation invariants remain intact.
- **Scaled continuation budget (`resolveMaxOutputTokenContinuations`) and original-effort restoration:**
  defaults to `3` continuations (`DEFAULT_MAX_OUTPUT_TOKEN_CONTINUATIONS`), scaling cleanly up to `5`
  (`HIGH_REASONING_MAX_OUTPUT_TOKEN_CONTINUATIONS`) for `high` / `max` / `xhigh` / `extra_high`
  reasoning turns with step-down enabled while preserving the `3`-continuation cap for lower or unset
  reasoning levels. The first cutoff fixes both the continuation budget and the step-down baseline
  for this recovery sequence (including when the initial level was unset). Later reductions to the
  bound model's effort affect individual retries without shortening that budget. Once a response
  lands (final text or tool calls), exhausts the budget, or recovers from a stream failure with
  accepted tool calls (`handleModelStepFailure` calling `completeOutputTokenRecovery(state)`
  immediately once accepted tool calls arrive), `completeOutputTokenRecovery` /
  `restoreOutputTokenRecoveryModel` restores the turn model's pre-recovery reasoning effort (when
  the loop is still on the same `(providerId, modelId)`) before in-turn tool execution (including
  subagent inheritance), turn-end reviews, inline guides, or subsequent model steps in the same
  turn, and clears the count and baseline together. Preserve the provider's raw finish reason and
  `isReasoningOnlyTruncation` signal (including `reasoningTokens` and `reasoning_loop_guard`) when
  selecting the continuation message.

### Adaptive effort- and prompt-size-aware stream idle timeout (`stream-idle-timeout.ts`)

- `DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS` (`600_000 ms`), `+30_000 ms` per retry in
  `resolveModelStreamIdleTimeoutMs`, and `readNextWithStreamIdleTimeout` abort/cancel behavior remain
  unchanged.
- `resolveAdaptiveStreamIdleTimeoutMs` separates first-byte prefill TTFT waiting (`firstByteTimeoutMs`,
  scaling linearly above `100,000` prompt tokens up to a `+480 s` prefill bonus and `+90 s`/`+180 s`
  for `high`/`max` effort, hard-capped at `1,200,000 ms`) from mid-stream inter-chunk idle waits
  (`midStreamTimeoutMs`, excluding prompt prefill delay, bounded effort headroom, hard-capped at
  `900,000 ms`) so 500K–1M prefill waits succeed while mid-stream hangs still abort promptly.

### Verification (Wave 4A-2)

- `apps/orvlet-cli/packages/core/test/contextAndReasoningLanding.wave4.test.ts`: covers
  `isReasoningOnlyTruncation`, conclusion-framed continuation prompts, initial-effort anchored
  step-down (`high -> medium -> low -> minimal` and `max -> high -> medium -> low -> minimal`),
  non-overwrite of stepped-down effort by active skill effort during recovery, original-effort
  restoration after recovery (including immediate restoration in `handleModelStepFailure` when
  stream failure recovery accepts tools, in-turn tool execution, and post-tool requests), 3-vs-5
  continuation scaling, and persisted hidden continuation cold-resume compatibility.
- `apps/orvlet-cli/packages/adapters/test/marathonThinkingAndLoopGuard.wave4.test.ts`: covers
  `resolveAdaptiveStreamIdleTimeoutMs` prefill vs. mid-stream separation, retry scaling, and upper
  bounds alongside streaming `reasoning_delta` loop guard and close-only `<think>` mode.
