# Plan approval and block comments

## Current flow

`ExitPlanMode` needs approval. The protocol interaction broker asks the desktop with a
`plan_approval` user-input request (question "Review this implementation plan.", one option
**Approve**, free text allowed). The answer maps to the permission decision:

- **Approve** (`answer: "approve"`): the tool runs, leaves plan mode and the model reads
  "User has approved your plan…" followed by the plan.
- **Revise** (free text): a deny with `reasonSource: "plan_approval_feedback"`; the text is queued as
  the user's follow-up message and the model revises the plan.
- Anything else, or declining: a plain deny that stops the turn.

## Block comments

While the plan waits for approval, the user can comment on individual blocks of it.

- **Blocks** are the plan's top-level markdown blocks: headings, paragraphs, fenced code blocks and
  each top-level list item. Blank lines separate blocks; a fenced block is never split.
- In the plan side pane (**View full plan**), each block has an **Add comment to this block** button
  (shown on hover and always reachable by Tab). It opens a text field; **Save** stores the comment
  under the block, where it can be edited or deleted. The pane header says "You can comment on the
  plan while it waits for approval." Commenting is offered only while that plan's approval is
  pending (the `ExitPlanMode` row is `pendingApproval`).
- Comments are drafts held in the renderer, keyed by task id and tool call id, until the approval is
  answered; they are cleared after an accepted answer. They are not persisted across relaunch.
- The approval panel shows "N comments on the plan will be sent" with **Revise** next to **Approve**
  when comments exist. Both send every comment:
  - **Approve**: `{ answer: "approve", planComments: [...] }`. The broker returns a `modify`
    decision whose input adds `approvalComments`; the tool output carries them and the approved-plan
    text lists them before the plan ("The user approved with these comments…").
  - **Revise** (or typed feedback): `{ answer: <feedback or "revise">, planComments: [...] }`. The
    broker's `plan_approval_feedback` reason is the feedback (or "Please revise the plan to address
    my comments.") followed by "Comments on parts of the plan:" and one line per comment.
- Wire shape (`packages/shared/src/plan-approval.ts`): `planComments` is
  `{ blockIndex, blockExcerpt (≤ 300 characters, the start of the block), comment (1–2,000) }[]`, at
  most 50. The agent validates it with `PlanApprovalCommentSchema`; an invalid list is dropped as a
  whole and the answer still counts. Comments never change the approval semantics: Approve still
  approves and Revise still denies with feedback.

## Structured, editable plans

`/plan [task]` switches the composer to Plan mode (unchanged). In plan mode the model is told to
write the plan's work as a Markdown checklist (`- [ ] step`), one line per step.

- **Steps.** `extractPlanSteps(markdown)` (`@orvlet/contracts`, `tools/plan-steps.ts`) reads the
  top-level task-list items (`- [ ]`, `- [x]`, `* [ ]`, `+ [ ]`, at most three spaces of
  indentation); when the plan has none, its top-level ordered list items (`1.`/`1)`). A step is the
  item's first line, trimmed, at most 500 characters; at most 50 steps. Nested items belong to their
  step and are not steps.
- **Editing before approval.** While the plan waits for approval the plan side pane has **Edit
  steps**: each step is a text field with **Move up**, **Move down** and **Remove**, plus **Add
  step**. **Done** rewrites the plan's step list in place (`replacePlanSteps`: the lines from the
  first to the last step are replaced by `- [ ] <step>` lines; a plan without steps gets a
  `## Steps` section at the end) and keeps the edited plan as a renderer draft next to the block
  comments (same key, cleared after an accepted answer). **Discard edits** returns to the agent's
  plan. The approval panel says "You edited the plan; Approve sends your version."
- **Wire.** The accepted plan answer carries `editedPlan` (the whole edited markdown, 1–20,000
  characters) next to `planComments`. The broker validates it (a non-string, empty or too long value
  is dropped and the answer still counts):
  - **Approve** with `editedPlan`: a `modify` decision whose input replaces `plan` with the edited
    text and sets `planEditedByUser: true`. The approved-plan file and the tool output carry the
    edited plan; the model reads "The user edited the plan before approving it. Follow this version."
    Only the broker sets `planEditedByUser` and `approvalComments`: when the model's own input
    carries either key, an approval strips them (a `modify` decision with the clean input).
  - **Revise** with `editedPlan`: the revision feedback adds "I edited the plan's steps to:" and the
    edited steps as a checklist.
- **Execution follows the plan.** When the approved plan has steps and the task has a session
  store, `ExitPlanMode` replaces the task's todo list with the steps (all `pending`, priority
  `medium`) and returns them as `todos` in its output. The model reads "The approved plan's N steps
  are now your todo list. Work through them in order: mark a step in_progress with TodoWrite when you
  start it and completed when it is done. Keep the step texts." The conversation projection turns
  that output into the task's plan state exactly like a TodoWrite result, so the status panel shows
  the steps at once and every later TodoWrite ticks them. The plan side pane (after approval) shows the approved plan's
  steps (the user's edited version, read from the tool result) as checkboxes with the current status from the task's plan state (matched by text, then
  by position); they are read-only there: the agent ticks them.
- A plan without steps behaves as before (no todo list is written).

## Implement in a fresh context

Row 1839. The approval panel has a second option next to **Approve**: **Approve and implement in a
fresh context** ("Approve the plan and start a new task that carries only the plan. This task has
used 62% of its context (124k of 200k tokens)."). The usage sentence comes from the task's latest
request against its model window (the same figures as the context meter); it is left out while the
usage is not known.

- **Wire**: the answer value is `implement_fresh_context` (`PLAN_APPROVAL_FRESH_CONTEXT_ANSWER`).
  The broker treats it as an approval that always runs through a `modify` decision: it adds
  `implementInFreshContext: true` to the tool input next to the user's `planComments` and
  `editedPlan`, if any. Only the broker sets the flag: an ordinary approval strips the same key from
  the model's own input, like `approvalComments` and `planEditedByUser`.
- **This task**: `ExitPlanMode` runs (the task leaves plan mode, the approved plan file is written),
  does not seed the todo list, and its output tells the model that the user approved the plan and chose
  a fresh context, that a new task is starting, and not to implement here (one sentence to confirm
  the handoff). The plan text is not repeated to the model.
- **New task**: after the agent accepts the answer, the desktop asks the shell to start a new task in
  the same workspace (the same path as suggested tasks and `/fresh`, so the workspace identity and a
  remote session id are kept) whose first message is the plan only:
  "Implement the following plan. It was approved in an earlier task; nothing else from that task is
  carried over, so read the code you need." followed by the plan the user approved (their edited
  version when they edited it). Nothing else from the first task enters the new context. If no shell
  listener takes the request, a toast says the plan was approved but a new task could not be started.
- **Without a desktop**: the CLI and other clients that offer only the options they render get the
  option in the question; choosing it approves the plan and stops the task as above.

## `/grill-me`

`/grill-me [task]` is a command of the bundled `orvlet-guide` plugin (`commands/grill-me.md`). It
asks the agent to interview the user before planning: sharp clarifying questions with
`AskUserQuestion`, one batch at a time (at most four questions per batch, each with two to four
concrete options and a recommended one first), each batch built on the previous answers, until the
goal, constraints, scope and acceptance checks are clear (at most five batches, or earlier when the
user says "enough"). It reads code as needed but edits nothing, then enters plan mode (when not
already in it) and presents a checklist plan with `ExitPlanMode`. It is available in the desktop and
the CLI and is not gated by dynamic workflows.

## Verification

- `apps/orvlet-cli/packages/bootstrap/test/plan-approval-fresh-context-row1839.test.ts` and
  `packages/ui/test/planFreshContext.test.ts`: the second option, the `modify` decision with edits and
  comments, the model's claim stripped, the tool leaving todos alone with its instruction to the model,
  the usage figures in the option, and the new task's first message (the edited plan wins).

- `apps/orvlet-cli/packages/bootstrap/test/plan-approval-response.test.ts`: approve with and
  without comments, revise with feedback and/or comments, invalid comments dropped, decline.
- `apps/orvlet-cli/packages/core/test/session-annotation-tools.test.ts` (plan approval part): model
  text of an approval with comments.
- `packages/ui/test/planComments.test.ts`: block splitting (fences, list items), comment store,
  response content building.
- `apps/orvlet-cli/packages/core/test/plan-steps.test.ts`: step extraction (checklists,
  ordered-list fallback, nesting, limits), `replacePlanSteps`, approval seeding the todo list, the
  model text for edited plans, plans without steps leaving todos alone, and the projection reading
  the seeded steps back.
- `apps/orvlet-cli/packages/bootstrap/test/review-feedback-broker.test.ts`: an approved edited plan
  replaces the plan, the model cannot claim edits or comments, revision feedback lists the edited
  steps, and `/grill-me` ships in every guide plugin asset list.
- `packages/ui/test/reviewFeedback.test.ts`: the steps editor model, edited-plan answer content and
  the step status matching.
- `apps/orvlet-cli/packages/cli/test/agent-tools-e2e.test.ts`: TodoWrite and TodoRead in the built
  CLI with a scripted model. The write summary and the stored list reach the model, the `todo` table
  of the session database holds the list in order, and the plan projection the desktop renderer
  uses (`extractPlanStepsFromToolInput` / `extractPlanStepsFromToolOutput`) reads the call.

## Note with the decision (specs/app-ui-refresh-2026-10.md §9)

The plan approval panel has a short **note with your decision** (content key `planNote`, at most 500
characters). With Approve it reaches the model with the approved plan (`approvalNote`); with Revise
it is the revision request. Only the broker can set `approvalNote`.
