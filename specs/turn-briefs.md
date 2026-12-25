# Turn briefs

## Behavior and authority

A brief is a generated, one-line recap of one finished agent turn. It supplements the recorded final answer. It never replaces that answer, starts another agent turn, executes tools, or changes task activity ordering. The task's AgentRuntime owns the preference, generation attempt, cancellation and durable result. UI sends ordinary validated v4 commands through its current task service and workspace identity; it only renders the resulting projection.

Automatic briefs are off by default. The task-scoped control explains that each brief makes an additional model request and may incur provider charges. Opting in applies to future successful turns; it does not sweep historical turns. Every eligible historical finished turn offers Generate, Retry and Cancel as appropriate, including interrupted/failed turns with recorded content. A running turn is ineligible. External-agent or control-only turns without a supported recorded model/content boundary report unavailable rather than borrowing another provider.

## Presentation

Each eligible reply offers a quiet **Summary** disclosure, closed initially. Opening it only
reveals controls; it never generates a brief or changes the task preference. A ready brief appears
as a one-line preview, with its complete text and model/usage details available when expanded.
Model choice, Generate/Retry, provider-charge information and the future-reply preference belong
inside the disclosure instead of an always-visible settings card under every answer. The latest
reply owns the one visible task preference. Existing automatic preferences remain unchanged.

Pending generation and failed attempts remain identifiable while collapsed. **Cancel brief** is
reachable while generation is pending even if the disclosure is closed. Exact failure details
and explicit retry are available on expansion; command errors remain visible. The disclosure uses
the shared accessible control, keyboard activation, semantic typography and wrapping layouts at
narrow pane widths. Its open/closed state is local presentation state, never a second runtime owner.
No storage migration, provider change, new request or retry policy is introduced.

## Model and private input

Generation uses the recorded turn's provider/model by default. The user may explicitly choose the current task model instead; its provider/model is displayed before generation. A missing recorded model refuses the recorded-model choice rather than falling back. There is no provider fallback. The exact provider/model is resolved against the current public model catalog, with its minimum supported reasoning option completed before the strict model factory is called. Missing or disabled entries refuse admission. The runtime makes one logical auxiliary request, with no tools, minimum supported reasoning, at most 256 output tokens and a 30-second deadline. Existing provider admission, authentication, privacy filtering and configured transport retry policy still apply; this feature has no retry loop.

The prompt contains at most 12,000 characters of the selected turn's visible user/assistant text and bounded tool names/status counts. It excludes reasoning, attachments, raw files, tool arguments and tool output. Truncation is recorded and shown. The model is instructed to describe observed outcomes, including failures, without inventing verification. A successful brief is one nonempty line of at most 240 characters. Tool calls, truncated output and invalid text are visible failures, never silently converted into a claimed generated recap.

Actual request usage is recorded using query source `turn_brief` and the originating turn's trace/anchor. It contributes to task model usage, separately from main-turn performance. A missing price or usage remains unknown. Automatic briefs carry the completed automation run's existing budget window and spend; historical explicit generation is a user action, not a resumed automation. Goal costs use all existing model facts once, and brief tokens supplement the main-turn goal counter. Existing run-budget admission must be respected; a spent/unreadable applicable budget refuses a brief. The brief cannot reopen a completed goal.

## Persistence, ordering and cancellation

The existing session-entry store holds `runtime/turn_brief_preferences` and `runtime/turn_brief` records with `touchSession: false`. No database migration is required. Each attempt has an immutable entry ID so an obsolete runtime cannot overwrite a newer attempt; the latest started attempt is projected for a turn. Records include a schema version, stable start/end message anchors, source branch generation, attempt ID, status, model identity, completion time and actual usage when supplied. Prompt text is not persisted in the brief record. Usage is written through the existing model-usage store. Brief prompt/completion events do not enter the normal turn activity stream.

Admission validates the active branch and finished boundary before reserving an attempt synchronously. Duplicate requests for the same pending attempt do not call the provider twice. Persistence precedes publication; writes for one runtime are serialized. The branch and active attempt are checked before persistence and again after awaited storage; Cancel during ready persistence replaces the attempt with a cancelled record and cannot publish ready. Every asynchronous boundary rechecks attempt identity, runtime lifetime and branch. Existing CommandInbox ordering and terminal-driver admission are preserved. Background generation holds existing runtime residency, not a new task queue or owner lease.

Cancel, opt-out, a new foreground turn, rewind, checkpoint restoration, shutdown or owner replacement aborts in-flight work. Before a durable branch change or execution of new foreground work, the existing owner waits for the aborted brief and its final serialized entry write. This settlement has a two-second deadline; failure or timeout refuses the new operation before mutation. It does not introduce a second accepted queue. A cancelled ready-write attempt is therefore terminal on cold replay even when its message anchors survive. Previously completed ready briefs remain available on retained anchors. A late response cannot publish success for a cancelled or obsolete attempt. Ready briefs survive restart. Pending records from a previous runtime are projected as interrupted and require an explicit Retry; startup never calls a model to recover them. Shutdown cancels before closing the store. Pending attempts remain interrupted on cold replay; no late callback reopens a closed store. In-progress persistence uses the existing store write path and is fenced again before publication.

Cold projection reads validated durable entries and only shows anchors on the active branch. A fork copies ready results only for included turns, remapping their anchors; pending work is not copied. Preferences are inherited explicitly with the fork, without generating historical briefs. Derived events are non-activity events. Brief state lives on the existing turn header, so transcript views do not invent a second history.

## Validation gates

Keep parity row 696 open until focused runtime/projection/UI tests and actual application acceptance cover explicit and automatic generation, real usage, restart, duplicate admission, provider failure, invalid/truncated output, Cancel, opt-out, new foreground work, shutdown/late output, branch changes and fork remapping. Prove no tools, no fallback, no private raw tool output, unchanged final answer and normal-turn count. Use the normal Host route and current task identity. A scripted provider qualifies adverse behavior; a cached local model separately qualifies real generated text. Source tests alone do not prove a working Electron/model path.

## Current qualification

Qualified on 2026-09-27 against the source desktop and staged Agent bundle:

- Focused runtime, input, budget, real SQLite, fork, projection and settlement checks: **25/25 passed**. Coverage includes bounded final-outcome input, strict catalog selection, no fallback/tools, invalid/truncated output, duplicate admission, actual late usage settlement, restart accounting, mixed/unknown costs, expired budget windows, owner replacement, retained anchors, cold interruption, fork remapping, and cancellation during a blocked ready save. The settlement tests prove successful cancellation before mutation, refusal on timeout or terminal-write failure, and preservation of previously completed recaps. Log: `/private/tmp/orvlet-turn-brief-settlement-final-tests.log`.
- UI hook check: **1/1 passed**, including synchronous duplicate suppression and fencing a late acknowledgement after workspace/task identity replacement. Log: `/private/tmp/orvlet-turn-brief-ui-hook.log`.
- Normal Host desktop acceptance, run by the coordinating agent with `node --import tsx scripts/verify-turn-brief-host.mjs --real`: **8/8 groups passed**, no renderer errors, across two actual Electron processes and restart. Final receipt: `$TMPDIR/orvlet-acp-test-bWqFxx/receipt.json`; screenshot: `turn-briefs.png` in the same directory. It qualifies default-off/no extra calls, explicit Generate, provider rejection, invalid/truncated output, Cancel and explicit Retry, automatic future-turn opt-in, durable ready history and interrupted pending work after restart, and opt-out. Nine brief attempts have nine usage facts; normal turn count remains three and original final answers remain visible.
- The same normal Host auxiliary-provider path generated one real recap with the cached MLX Qwen3-0.6B fixture. The loopback fixture proxy maps its configured `fixture-model` alias to native `library/brief/_root`; normal agent turns and adverse cases are scripted. Native output completed with `stop`, **141 input / 8 output / 149 total tokens**. Engine SHA-256: `4707ae857ba27571e5c9f3e1d7dc76b221665cc36da562849e23607dd3ba6a76`. All 12 model/config/tokenizer artifact hashes were identical before and after inference; no model download or user model setting was involved.
- Final Agent staging completed successfully after the settlement repair. The coordinating agent independently passed the 25 focused checks, full typecheck, lint (87 warnings, no errors) and architecture check (no violations).

The real app flow uses ordinary Local Host routing and durable storage, not a substitute UI service. The delayed-write, owner-replacement and fork cases are focused executable tests; they are not claims of live remote-provider or multi-Host acceptance. The native gate proves one genuine local generated recap, not general recap quality across models. This is source desktop/runtime qualification, not signed, notarized or distributed-release acceptance. Shutdown refuses provider responses arriving after shutdown and does not reopen the store; already committed valid results survive, while durable pending attempts require an explicit retry.
