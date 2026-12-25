# Questions that do not block the turn

The agent can explicitly use `AskUserQuestionAsync` for clarification while it continues independent
work. `AskUserQuestion` remains the blocking default. Neither kind of question grants permission
or approves a plan, a tool, credentials, publication or another privileged action.

## Ownership and eligibility

The completed, model-visible tool part in the task's persisted transcript owns the question.
There is no independent mutable question database. The tool accepts one to four multiple-choice
questions with an optional custom answer and returns immediately. Its full tool-call identity is
retained; short hashes are not identities. It is exposed only to a main task with the desktop's
interactive protocol host, in Full and Compact prompt profiles. Minimal intentionally keeps
only its existing core tool set. Headless tools, subagents and RunCode do not acquire this capability.
The tool description requires continued independent work and forbids using it for approvals.
Terminal and other clients without this answer UI retain the blocking tool.

## Answer admission and persistence

The user drafts an answer inline, then explicitly submits it. The composer and its attachments
are unchanged. Submission uses the existing `sendText` command, with a validated answer binding:
exact assistant-message id, full tool-call id, and the questions as displayed. The runtime checks
that the named assistant message still belongs to this task's effective model-visible history,
that its exact tool part completed successfully as `AskUserQuestionAsync`, and that its questions
match the displayed snapshot. Unknown, removed, changed, failed and cross-task questions fail
closed before an input is durably admitted.

The existing CommandInbox session admission gate serializes validation and input persistence.
The answer binding is stored with the same canonical input intent as its text, not in another
answer queue. A previously durably admitted answer for that question rejects a second distinct
command. An exact command retry retains existing CommandInbox idempotency. Cancelled or discarded
answers remain recorded submissions; they do not silently re-open a question. The user can always
send an ordinary correction through the normal composer.

The server requires a deterministic command id scoped to its message/tool identity. The question
card reads
its receipt through the existing command-query operation after restart or reload. It reports
accepted, failed or discarded delivery honestly and does not infer success from a local click.
An uncertain send remains pending until readback; it does not generate another answer. The
persisted user message remains the readable answer text.

Delivery follows normal ordering: while busy, guide or queue according to existing task policy;
while idle, start the next turn. Owner/lease checks, stale epochs, remote workspace/session routing,
read-only task restrictions and existing input admission ordering remain authoritative. Answer
text is ordinary user input; it is never passed to a permission-resolution operation or treated
as a standing approval. Elapsed time is never an answer.

## UI

A successful question tool row shows the questions, option controls and custom-answer fields.
The user may edit these fields without blocking the agent. Send is enabled only after every
question has an answer. The row shows submission/readback errors and prevents duplicate sends.
A shared or read-only view displays the question without answer controls. Drafts are transient;
accepted answer identity and delivery receipts survive restart. Task changes fence outstanding
readback and send results so another task cannot inherit answer state.

## Unanswered blocking questions

A blocking `AskUserQuestion` that nobody answers does not wait forever by default. Settings →
General → **Continue without my answer after 5 minutes** (`askUserQuestionAutoResolutionEnabled`)
is on by default (decided 2026-10-20, row 1622; see `specs/settings-structure.md` for how
stored values are kept). While it is on, the Local Host's interaction registry arms each new
`AskUserQuestion`: after a 60-second hidden grace the question panel and the sidebar badge show a
countdown, and at five minutes the question resolves exactly once with empty answers. The agent
continues on its own judgment and the step stays marked **No answer; continued automatically**.
The question panel shows its countdown only in the final minute; the registry's persisted state
carries the full timeline. The persisted tool part keeps only the model text
(`ASK_USER_QUESTION_NO_ANSWER_MODEL_CONTENT` in `@orvlet/shared`), and the transcript reads that
exact text as "no answers" so the marker survives reload. The blocking `AskUserQuestion` is a
Full-profile tool; Compact and Minimal sessions do not offer it, so they have nothing to arm.

- Any interaction with the question panel snoozes that question's countdown permanently; a
  snoozed question waits for the user.
- Turning the switch off snoozes questions that are already waiting; turning it on arms only
  questions asked afterwards (non-retroactive).
- A user who explicitly turned the switch off keeps it off; only the unset default is on.
- Permission requests, plan approvals, workspace hook reviews and MCP elicitations never arm and
  always wait. Elapsed time never grants permission.

## Verification

Required focused checks cover immediate tool completion and eligibility, continued work before
an answer, same-turn/next-turn delivery, actual persisted input/readback after restart, invalid,
orphaned, changed and duplicate answers, concurrent admission, rendered drafting and explicit
submission, and read-only/identity-change behavior. Source tests and process fixtures do not imply
packaged Electron or live remote-host acceptance.

## Question review page and Why line (row 2073, ThinkRail parity)

`packages/ui/src/v4/questionWizard.ts` is the pure model for a multi-question card: Next advances once the
current question is answered, the Review page alone shows Submit (`canSubmit`) and lists every question with
its selected and custom answers and per-option notes (`buildReview`), and a recommended option with an
explanation shows an inline `Why:` line (`whyLine`). A single question keeps today's one-page Send.

`AsyncQuestionCard` still renders all questions on one page; wiring the wizard into it, and carrying `why`,
`recommended` and notes through `asyncQuestionInputSchema`, is not yet done.

Executed: `tsx --test packages/ui/test/questionWizard.row2073.test.ts`. Not run: Electron.

## Question review page: wiring (second pass)

`AsyncQuestionCard` steps through multi-question cards with Next, shows the optional `recommended`/`why` option
fields as a `Why:` line, takes optional per-option notes, and ends on a Review page that alone shows Send answer;
notes ride in the submitted answer text. `asyncQuestionInputSchema` gained optional `recommended` and `why`.

Executed: `packages/ui/test/asyncQuestionWizard.row2073.test.tsx` and the real Electron run
`thinkrail-chat-real-app.row2043.mjs`.
