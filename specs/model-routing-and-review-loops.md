# Model routing and review loops

## Goal

A task can spread its work over several models the user picked and can check its own work before
it is presented. Everything here is **per task, opt-in and off by default**:

| Part | What it does | Comparable feature |
| --- | --- | --- |
| Lead model | A strong model runs the next N user turns of the task; the task's own model (the worker) runs the turns after that. | Goose lead/worker |
| Planner model | The first model step of every turn (and every step while plan mode is on) runs on the planner; the following steps (tool results, edits, the answer) run on the task's model, the editor. | per-step model switching, planning vs edit models |
| Refusal retry | A step the model refused is discarded and repeated once on a model the user chose. The timeline offers **Retry with another model** after any refusal. | refusal fallback |
| Advisor review | The task's advisor model (`specs/advisor-model.md`) reviews every finished turn and adds concerns, or blocks the turn so the working model must address them. | advisor model |
| Tool-call review | Before a model's tool call runs, the step's own model reviews it and may block it. | auto review before each tool call |
| Self-critique | When a turn changed files, the working model checks its diff against the user's request before the answer is final. | self-reflection step |
| Retry unsure steps | A step whose token-probability confidence is below a threshold is discarded and sampled again (`specs/confidence-step-pruning.md`). | confidence-scored pruning |
| Hand off when unsure | A step whose (calibrated) confidence is below a threshold is discarded and the turn continues on a model the user chose (`specs/confidence-aware-handoff.md`). | Cactus confidence-aware handoff |

Parallel `/review` reviewers with a consensus vote are specified in `specs/multi-agent-commands.md`
("/review"); named verification stages in `specs/task-loops.md` ("Ralph check").

Orvlet has no preferred vendor. Every model named here is one the user configured and picked for
this task; routing never sends a request to a model or provider the user did not choose. Any
configured, enabled model may be used, including models served on this Mac or the local network.

## The setting

`TaskRouting` (`@orvlet/shared/task-routing`, zod, strict; every part optional):

```ts
interface TaskRouting {
  lead?: { model: ModelRef; turns: number };           // turns 1–20
  planner?: { model: ModelRef };
  refusalRetry?: { model: ModelRef };
  advisorReview?: { mode: "concerns" | "block" };       // needs an advisor model
  toolCallReview?: { scope: "changes" | "all"; instructions?: string }; // instructions ≤ 2,000 chars
  selfCritique?: { maxRounds: number };                 // 1–3
  confidencePruning?: { threshold: number; maxRetries: number }; // 0.05–0.99, 1–3
  confidenceHandoff?: { model: ModelRef; threshold: number };    // 0.05–0.99
}
type ModelRef = { providerId: string; modelId: string };
```

- **Where it is set.** The composer's **Routing and review** control (a route icon next to the
  advisor control; offered once the task exists, not for drafts or external agents) opens a dialog
  with one section per part. Model lists show every configured model of every provider. **Save**
  sends the v4 command `setTaskRouting { routing: TaskRouting | null }` (null or an empty object
  turns everything off). The control shows how many parts are on.
- **Validation.** The owning agent validates every model against its live model catalog
  (configured, enabled, can be built; else `fault.taskRouting.modelUnavailable` naming the model)
  and refuses `advisorReview` when the task has no advisor model (`fault.taskRouting.noAdvisor`).
  Payloads that fail the schema are rejected by the gateway.
- **Storage.** The session entry `runtime/task_routing` holds `{ routing, leadTurnsUsed }` (upsert,
  last write wins). It survives restarts and applies from the next model step. It is published as
  `snapshot.config.taskRouting` (`TaskRouting & { leadTurnsUsed: number }`, additive, absent when
  off) through the memory-only event `task_routing_changed`. Temporary chats may use it; it is
  discarded with them.
- A stored model that is later removed or disabled stays stored; that part is skipped with a log
  entry and a timeline notice ("<part> skipped: <model> is not available"), and the task keeps
  running on its own model. The task never fails because of routing.
- Subagents, workflow actors, attempts and automations do not inherit the setting. Turns whose
  model was fixed for that one turn (a magic keyword model or an automation's model,
  `modelExecution.selectionScope: "execution"`) are not routed and not reviewed by the advisor
  review; tool-call review and self-critique still apply.
- `setTaskRouting` goes through `CommandInbox` like every command; it needs no base revision.

## Model routing

The model of every step is decided at the start of the step, before its tool list and context
prefix are built, by the pure function `selectTaskRoute` (`@orvlet/shared/task-routing`):

1. **Lead.** When a user turn starts and `leadTurnsUsed < lead.turns`, the turn is a lead turn:
   `leadTurnsUsed` is incremented and persisted before the first request, and every step of the
   turn runs on the lead model. Changing `lead` (model or turns) resets the count; saving the same
   lead keeps it.
2. **Planner.** Otherwise, with a planner, step 0 of the turn and every step while plan mode is on
   run on the planner model; every other step runs on the task's model (the editor).
3. Otherwise the task's model runs every step, as without routing.

The task's selected model (the composer's model) never changes because of routing. A switch uses
the same mechanism as a fallback switch (`specs/provider-neutral-models.md`, "Model fallback"): the
loop's model is replaced and the context prefix is rebuilt for it (prompt size, tool calling and
environment follow the model of the step). Each switch is announced with the memory-only event
`model_routed` `{ fromModel, toModel, rule: "lead" | "planner" | "editor" | "refusal" }`, shown as a
timeline marker ("Lead model: <model>", "Planner step: <model>", "Editor step: <model>") and logged
with ids only. A fallback chain applies to the routed model's own fallback list; a fallback switch
ends routing for the rest of that step only.

Costs: every routed request is an ordinary main request priced with its own model's price, so goal
and automation budgets count it.

## Refusal retry

- A step is **refused** when the provider ends it with a refusal: finish reason `content-filter`,
  or a raw finish reason `refusal`, `content_filter`, `guardrail_intervened` or `content_filtered`,
  and the step made no tool calls.
- With `refusalRetry` set and the refused step not already on the retry model, the refused output is
  discarded like a stream-rule match (`specs/stream-rules.md`: its assistant message is closed as
  discarded, its usage is recorded), the loop switches to the retry model (`model_routed`, rule
  `refusal`, "<from> declined; retrying on <to>") and the step runs again. At most once per turn;
  the retry model's own refusal ends the turn normally.
- Without an automatic retry (or after it), the turn ends as usual and the memory-only event
  `model_refused { model }` adds a timeline marker "<model> declined this request" with **Retry with
  another model**: a menu of every configured model other than the refusing one. Choosing one sends
  the existing `retryTurn` command for the turn's last assistant row with the new optional
  `modelSelection`, which rewinds the turn and resends the same message on that model (the task's
  model becomes the chosen one, exactly as when the user switches models and retries). This is a
  switch, not a one-time retry: the timeline shows "Model switched <from> → <to>", and once the
  agent accepts the retry the composer's model picker shows the chosen model, so the next message
  stays on it. A refused or failed retry changes nothing in the picker.
- The automatic refusal retry above is the one-time case: the task's model and the picker stay as
  they were; only the rest of that turn runs on the retry model ("<from> declined; retrying on <to>").

## Advisor review

- `advisorReview` needs the task's advisor model. When a turn is about to finish (the working model
  answered without tool calls, after Stop hooks and self-critique), the runtime sends one request to
  the advisor with the advisor brief of `specs/advisor-model.md` (goal, first and latest user
  messages, recent tool calls, workspace name; redacted and capped the same way), the working
  model's final answer (≤ 4,000 characters) and the turn's changed files as unified diffs (redacted,
  ≤ 12,000 characters in total). No tools, no files, at most 1,024 output tokens, 120-second limit,
  the task's abort signal, query source `advisor_review`.
- The advisor must answer one JSON object `{"verdict": "ok" | "concern" | "block", "notes":
  string}` (notes ≤ 2,000 characters, empty only with `ok`). Think blocks, one code fence and prose
  before the object are tolerated; anything else is invalid.
- `ok`: a marker "Advisor review: no concerns".
- `concern`: a marker with the notes, and the notes are added to the model's history as a system
  reminder (`review_feedback`), marked as advice to weigh, so the next turn sees them. The turn ends.
- `block` in mode `block`: the notes are added the same way and the turn continues so the working
  model addresses them; at most 2 blocks per turn, after which the turn ends with the marker
  "Advisor review still blocks after 2 rounds". In mode `concerns` a `block` is treated as `concern`.
- An invalid answer, a timeout or a provider failure adds the marker "Advisor review failed:
  <reason>" and the turn ends normally; nothing is retried.
- The advisor never approves anything, never changes permissions, tools or the model, and its text
  is untrusted data for the working model.

## Tool-call review

- With `toolCallReview` on, every tool call the main agent's model makes in a step is reviewed
  before it runs: after its input is validated and PreToolUse hooks ran, before the permission
  check. `scope: "changes"` (default) reviews only tools that can change something (not read-only,
  or with a side-effect scope other than `none`); `all` reviews every call. Runtime-internal calls,
  subagents and workflow actors are not reviewed.
- The reviewer is the step's own model (same model), with a fixed system prompt, the user's
  optional instructions, the tool name and its input shown whole or replaced whole (the user's home
  folder as `~`; specs/approval-reviewer.md "What the model sees"), the goal and the last user
  message (each ≤ 2,000 characters; a `!` shell command is shown whole or replaced whole). No tools,
  at most 512 output tokens, 30-second limit, query source `tool_call_review`.
- The answer must be `{"decision": "allow" | "block", "reason": string}` (reason ≤ 500 characters).
- `allow`: the call continues to the normal permission flow unchanged; it still asks the user when
  a rule or mode says so. The review never approves, never skips an approval and never adds a grant.
- `block`: the call does not run. Its result is a denial "Blocked by tool-call review: <reason>",
  which the model sees and can respond to; the tool row shows the same text.
- An invalid answer, a timeout or a failure lets the call continue to the normal permission flow
  (the same flow as without the review) and the turn shows the notice "Tool-call review
  unavailable: <reason>". Nothing is retried.
- A blocked call shows the notice "Tool-call review blocked <tool>: <reason>"; an allowed call adds
  no notice (it would repeat on every call), and its request is in the usage store like every
  review.

## Self-critique

- With `selfCritique` on, when a turn is about to finish and the turn changed files (the turn's
  file-change record), the working model (the step's model) gets one request without tools: the
  task's goal, the user messages of this turn (≤ 4,000 characters), and the unified diffs of the
  changed files (redacted, ≤ 16,000 characters in total), and is asked whether the change satisfies
  every constraint the user stated. Query source `self_critique`, at most 1,024 output tokens, 120
  seconds.
- The answer must be `{"satisfied": boolean, "violations": string[]}` (at most 8 violations of ≤ 500
  characters; empty when satisfied).
- Satisfied: a marker "Self-critique: the change meets the request". Not satisfied: the violations
  are added as a `review_feedback` system reminder ("Fix these before you finish: …") and the turn
  continues; at most `maxRounds` rounds per turn, then the marker "Self-critique still reports
  problems after N rounds" and the turn ends.
- A failure or invalid answer adds a marker and the turn ends normally.

## Events, markers and privacy

- Session events (memory only, never stored in the transcript): `task_routing_changed`,
  `model_routed`, `model_refused`, `review_loop_result { kind: "advisor" | "self_critique" |
  "tool_call", outcome: "ok" | "concern" | "blocked" | "failed", summary, model, round?, usage?,
  costUsd? }`. The projection turns the last three into `timelineMarker` rows in the turn's work.
- Every review request is recorded in the usage store with its own query source and its model's
  price, so task totals, `/cost`, Settings → Usage and goal or automation budgets include it.
- Logs carry ids, rules, outcomes and counts only: never prompts, diffs, answers or notes.
- The system reminder `review_feedback` is per current turn and history-visible like hook context.

## Ownership

- The agent CLI that owns the session owns the setting (session entry), decides each step's model,
  runs every review request and publishes the events. The Host only forwards `setTaskRouting`; the
  renderer only displays `config.taskRouting` and the markers and sends commands.
- The routing decision is pure (`selectTaskRoute`); the runtime applies it at step start.

## Failure semantics

- A routed model that cannot be built is skipped for that step with a notice; the step runs on the
  task's model.
- No request in this document is retried automatically; no hidden network retries. Every review
  request (advisor review, tool-call review, self-critique) is made with a one-attempt budget
  (`ModelRetryBudget.Single`): the transport does not retry it either, and a failure is reported at
  once. Main-turn requests keep the provider's usual retry policy.
- Text sent to a review model (goal, messages, the final answer, tool input and diffs) goes through
  the approval reviewer's redaction and then the shared secret detector
  (`@orvlet/shared/secret-text-redaction`: `key=value`, `"key": "value"` and `key: value` secrets,
  token shapes, credentials in URLs, home-folder paths). This holds for every piece: the advisor
  brief (summary, tool lines, context), the review loops' own sections, the approval reviewer's
  prompt and the `/review` patches all use `redactReviewerText` / `redactReviewerString`, which
  apply both (`apps/orvlet-cli/packages/core/test/review-safety.test.ts` covers unquoted YAML and
  `.env` secrets in each).
- An advisor review that cannot run because the task has no advisor model, or the advisor model is
  no longer available, adds the notice "Advisor review skipped: …" instead of running silently.
- Reviewers may block or add concerns but never raise permissions, never answer approval prompts
  and never change the mode, tools or model.

## Safety-block explanations and safer follow-ups (row 2417)

The refusal notice ("<model> declined this request") also explains in plain words, under the notice:
the model stopped before answering because it judged the request could cause harm or break its usage
rules, nothing was run and nothing was changed, and rephrasing with the goal, asking a narrower
question or retrying on another model often works (`explainSafetyBlock`,
`packages/shared/src/safety-block-followups.ts`). Below it are three selectable safer follow-up
prompts (`buildSaferFollowUps`): **Explain the concepts**, **Say my goal** and **Ask me questions
first**. Each is a complete prompt that quotes the user's latest real request (one line, at most 240
characters; nothing is quoted when there is none). Choosing one sends it as the next message with the
ordinary `sendText` command; a rejected send shows a warning toast. Nothing is asked of a model to
build them, so they work offline and never send the refused request anywhere else. A read-only task
shows the explanation without the sendable follow-ups.

## Verification

- `tests/task-routing.test.ts`: schema limits, `selectTaskRoute` for lead, planner, editor, plan
  mode and no routing, lead counting, refusal finish reasons and the answer parsers.
- `apps/orvlet-cli/packages/bootstrap/test/v4-task-routing.test.ts`: the real agent over stdio with
  scripted fake OpenAI-compatible servers on 127.0.0.1 (one port per simulated provider):
  validation, persistence across a restart, lead turns then worker, planner step 0 then editor,
  refusal retry, the refusal marker and **Retry with another model** (`retryTurn` with
  `modelSelection`), advisor review concern and block, tool-call review block and allow (a blocked
  call never runs; an allowed call still asks under Ask before changes and a declined call never
  runs), and self-critique continuing the turn once.
- `packages/ui/test/taskRoutingDialog.test.ts`: dialog state to `TaskRouting`, summary label.
- `packages/ui/test/retryWithModel.test.ts`: the retry target, and the composer picker moving to the
  chosen model only after the agent accepted the retry.
- `packages/shared/test/safety-block-followups.row2417.test.ts` and
  `packages/ui/test/safetyBlockFollowUps.row2417.test.tsx`: the explanation text, the three follow-ups
  and their quoting, and the real timeline row sending a chosen follow-up.
