# Independent review of each finished plan step

## Goal

Opt-in, per local project: when a step of a task's plan is marked done, a hidden read-only reviewer
on the default review model checks the step's changes and returns a strictly validated verdict. Its
findings are filed in the Review pane. If it asks for changes, a fix request goes to the worker's
chat, but only a bounded number of times per step. The reviewer never changes a file; an answer that
does not validate is a failed review and never an approval.

The behaviour is written from the problem statement (ledger row 2028, JetBrains ThinkRail rank 4,
clean-room: only the public behaviour description was used; no code or prompt text of that product).
It extends `specs/change-review.md` (the manual reviewer whose run machinery, findings and store it
reuses), `specs/auto-commit.md` ("Plan steps", whose step windows define a step's scope),
`specs/spec-graph.md` (the Spec read tools) and `specs/multi-agent-commands.md` ("Review delivery",
the default review model).

## Settings

Settings -> Git -> Automatic commits (the per-project card), next to the commit settings:

- **Review each finished plan step** (`settings.reviewPlanSteps`, off by default; it spends model
  calls).
- **Fix rounds** (`settings.planReviewFixRounds`, 0 to 3, default 2). A missing or out-of-range
  value reads as 2. 0 files the findings without asking for fixes.

They live in the Host's `<data root>/auto-commit.json` with the other per-project settings, keyed by
`workspaceIdentity?.trim() || workspacePath`, and are independent of the commit settings: reviewing
works with plan-step commits off. Only local projects: a remote workspace identity is refused by
the settings store and its steps are never observed, so **a remote project's steps are not reviewed**
(the setting's description says so).

## Trigger and scope

- The Local Host's single plan observer (`packages/services/src/git/planStepBinding.ts`,
  `specs/auto-commit.md` "Plan steps") reports each plan the main agent writes; it is shared with
  plan-step commits, so there is exactly one listener per running turn for both features. The plan-step engine
  (`packages/services/src/git/planStepCommitService.ts`) records a window when a step becomes
  `in_progress` (HEAD and the uncommitted paths with content hashes) if the project turned on
  committing **or** reviewing, and settles it when the step becomes `completed`. It then calls
  `onStepFinished` (only for projects that turned on reviewing) with the step's **scope**: the
  repository root, the project folder prefix, the HEAD recorded at the start and the paths that
  changed inside the window (new paths, earlier uncommitted paths that changed again, and the paths of
  commits made meanwhile). When the same call also commits (plan-step commits on), the commit happens as
  before; review reads the paths against the recorded HEAD, so committed and uncommitted changes are
  both shown.
- No review is started, and a record "Not reviewed: <reason>" is filed instead, when: there is no
  recorded window (the step went from `pending` to done, or the baseline could not be read); another
  task's window overlapped (the changes cannot be attributed to this step); the branch no longer
  continues from where the step started; the step changed nothing; or nothing it changed is readable
  (binary, too large, more than 40 files or 200,000 characters of patches; skipped files are named).
- The diff is `git diff <recorded HEAD> -- <path>` per path in the project folder (read-only trust)
  with new, untracked files rendered as added files. Paths are shown relative to the project folder.
- When a local turn starts in a project that turned on plan-step commits **or** reviews, the Host's
  plan observer listens to that session's agent events for the turn (one listener, ended with the
  turn) and reads each successful `TodoWrite` result, with or without an open task view; it adds
  nothing to the task adapter's streams. The first plan seen in a session is preceded by the plan it
  replaced, so a step already `in_progress` before the turn is not mistaken for one never seen
  starting. Reviews of one project run one at a time.

## The reviewer

- **Run.** The Host calls `IOrvletAgentService.reviewChanges` with `mode: "plan-step"`, the
  worker's `sessionId` (the review runs in the task's live session, like the manual reviewer),
  `sourceLabel` = the step text (at most 300 characters) and the step's patches.
  `workspace/reviewChanges` is the manual reviewer's request; no new protocol method. The run is
  hidden: its model requests use query source `change_review`, never appear in the conversation, and
  progress is not shown.
- **Model.** The **default review model** (`gitWorkflow.reviewModel`, Settings -> Git -> Code review,
  `specs/multi-agent-commands.md` "Review delivery"), passed as the request's `modelSelection`; a
  model that is not configured and enabled refuses the review (a failed review). With no review model
  the reviewer's usual choice applies (Subagent role, else Approval reviewer role, else the session's
  model). The runtime compares the model it used with the worker session's model and returns
  `sameModelAsWorker`; when it is true the outcome says "Same model as the worker." The runtime never
  silently picks another vendor.
- **Tools** (`PLAN_STEP_REVIEW_TOOL_NAMES`): `Read`, `Grep`, `Glob`, `Bash`, `SpecGrep`, `SpecGet`,
  `SpecSlice`, `SpecValidate`. Only the ones the session registers are offered (Grep and Glob are
  absent with embedded search; the Spec tools need the Full prompt profile). Every call is checked
  before it runs: a tool outside the list is refused, a path outside the project is refused (after
  following links), and a `Bash` command must pass the runtime's read-only command classifier
  (`isRuntimeReadOnlyBashCommand`: no writes, redirects, environment assignment or background
  jobs; `git` only in a safe context), otherwise "only read-only shell commands can be run during a
  step review". Allowed calls run through the tool executor in build mode with a broker that denies
  every prompt, so the reviewer can never ask the user anything. No Write, Edit, `SpecCreate`,
  `SpecEditFrontmatter`, MCP, web or subagent tools. The loop is the manual reviewer's: at most 12
  model requests, the last without tools.
- **Prompt.** The step title, the diff, file and spec contents and tool output are untrusted data.
  The reviewer approves a sound step even with nits and asks for changes only for problems to fix now.

## The verdict

`planStepReviewVerdictSchema` (`packages/shared/src/plan-step-review.ts`, exported with its type; the
guide rail of row 2029 reads `summary` and `readingOrder` from it) is strict (unknown keys rejected at
every level):

```
{ "verdict": "approve" | "request_changes",
  "summary": string (at most 1000 characters),
  "findings": [{ "path": string, "line"?: positive integer,
                 "severity": "blocker" | "major" | "minor" | "nit", "body": string }]   (at most 30),
  "readingOrder"?: [{ "path": string, "why": string }]                                  (at most 30) }
```

A `request_changes` verdict must carry at least one finding (it would send the worker nothing to
fix). `parsePlanStepReviewAnswer` removes `<think>` blocks and one Markdown fence, tolerates prose
before a final object that starts with `{"verdict":`, and repairs nothing else. The runtime validates
the answer and throws on failure; the Host validates the returned verdict again. **Anything that does
not validate - non-JSON, a wrong enum, an unknown key, a missing verdict, a provider error, a refused
model - is the outcome "Review failed: <reason>" and is shown; it is never an approval, never starts
a fix request and leaves the step unreviewed.**

## Findings and the Review pane

The Host keeps the project's latest 40 review records in memory (`IPlanStepReviewService`:
`list`, `onDidChange`; `packages/services/src/plan-step-review/`). A record is one review of one step:
`status` (Reviewing, Approved, Changes requested, Fix rounds exhausted, Review failed, Not reviewed),
a message, the model, `sameModelAsWorker`, the verdict, the patches read, the step text and the round
(0 for the first review). The Review pane (`GitPane`, local projects only) reads the list when it
opens and follows `onDidChange` (`usePlanStepReviews`). The newest record of each step supersedes its
earlier rounds.

The findings are filed in the **same renderer store the manual reviewer uses** (`useChangeReviewStore`,
key `workspaceKey + "\0plan-step"`): each finding becomes a `ChangeReviewFinding`
(`planStepFindingToChangeReviewFinding`): severity blocker -> P0/high, major -> P1/high, minor ->
P2/medium, nit -> P3/low; the title is `[<step>] <first line of the body>`; a finding without a line
sits on line 1; anchoring and dropping of findings outside the reviewed files are the manual
reviewer's (`anchorChangeReviewFindings`). The Plan step reviews card
(`PlanStepReviewCard`) lists each step with its outcome, the reviewer's summary and the open findings
with their path and line.

## The fix loop

- `approve` -> outcome Approved; nothing is sent.
- `request_changes` with fix requests left (fewer than `fixRounds` sent for this step) -> the Host posts
  one message to the worker task's chat through its normal command path (`sendConversationCommandV4`
  `sendText`, `requestedDelivery: "guide"`, so it joins a running turn or starts one; admitted by the
  runtime's CommandInbox like any input): "An independent reviewer checked the plan step "<step>"
  and asked for changes (fix round N of M)", the summary, an instruction to check each finding against
  the code, fix real ones and say why others are not problems, and one numbered line per finding with
  severity, path and line. The count for the step goes up only when the task accepted the message; a
  refused message is reported ("did not accept the fix request") and ends the loop for that step.
- When the worker's next turn ends successfully (the task index's terminal event), the same step scope
  is reviewed again (a diff against the same recorded HEAD and paths, now showing the fix). It counts
  toward the cap: with `fixRounds` = 2 there are at most three reviews and two fix requests. A turn that
  fails or is interrupted ends the loop with "The fix turn did not finish, so the step was not reviewed
  again."
- `request_changes` with no fix requests left -> "Fix rounds exhausted"; the findings stay filed, nothing
  more is sent or reviewed.
- Each outcome replaces the earlier record of the same round in place and is logged by scope
  `plan-step-review` with counts only, never patches or finding text.

## Failure semantics and limits

- The setting is read when the step settles; turning it off later stops new reviews, not a running one.
- Records are memory only and are lost when the Host restarts; findings that were filed in the Review
  pane's store are per window.
- A turn-end signal between a review and the fix request being processed by a running turn can start the
  re-review early; the next verdict then simply reports what is still wrong.
- The hidden review spends tokens on the review model; usage is not shown in the card.
- Nothing is retried automatically; no network call other than the chosen model's provider.

## Verification

Executed (2026-10-26): see the receipt
`docs/parity-workstreams/receipts/thinkrail-20261026/row2028/README.md` for exact numbers.

- `pnpm exec tsx --tsconfig packages/shared/tsconfig.json --test packages/shared/test/plan-step-review.row2028.test.ts` - 7 tests: the strict verdict schema (valid, fenced, trailing object; unknown key at each level; wrong enum, type and cardinality; non-JSON), the tool allowlist constants, fix-round bounds, the finding mapping and the fix request text.
- `pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/planStepReview.row2028.test.ts` - 11 tests through the real plan observer on real temporary Git repositories with a scripted reviewer: approve sends no fix; request_changes sends a fix then re-reviews the same scope after the turn ends; the cap (2 fixes, then exhausted; 0 rounds); invalid / missing / thrown verdicts are Review failed and never approve; the review model is passed and the same model is recorded; refused fix request; failed fix turn; opt-in, with and without plan-step commits; not-reviewed reasons.
- `pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/planStepReviewAdapter.row2028.test.ts` - 1 test: `TodoWrite` results through the shared Host plan observer (`bindPlanStepsToTaskIndex`, no task view, plan-step commits off) reach the reviewer and the fix loop. (Rewritten at integration when the two rows' observers were unified.)
- `pnpm exec tsx --test apps/orvlet-cli/packages/core/test/plan-step-review.row2028.test.ts` - 3 tests: allowlist, refusals, loop.
- `pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/plan-step-review.row2028.test.ts` - 2 tests on the real agent over stdio against two scripted OpenAI-compatible servers: the reviewer runs on the chosen model, not the default; the offered tools are read-only; a mutating `Bash` command and `Write` are refused and nothing is written; an invalid answer fails the review.
- `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/gitPlanStepReview.row2028.test.tsx` - 3 tests: the setting and fix rounds (saved without disturbing other settings), the entry builder, the hook and card with findings in `useChangeReviewStore`.
- Gate: `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`, `pnpm check:english`.

Real Electron run: `lane.sh app tr2028 -- node --import tsx tests/fixtures/plan-step-review-real-app.row2028.mjs` on a disposable profile with scripted loopback models (worker and review model), PASSED: the review ran on the review model with read-only tools, request_changes was filed in the Review pane and a fix request reached the worker, the fixed step was reviewed again and approved, and a non-JSON reviewer answer showed Review failed without a fix request. Receipt: `docs/parity-workstreams/receipts/thinkrail-20261026/row2028/electron/`.

Not run: the reviewer's own tool calls inside Electron (the scripted server answers non-streamed requests with text only; covered by the real-agent stdio test); a real cloud or local model as the reviewer or worker (Electron used scripted loopback
models); a remote workspace (never started by design); the packaged app; a long task whose plan
changes while no task view is open.
