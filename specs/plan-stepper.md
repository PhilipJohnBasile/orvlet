# Plan stepper, next action and Markdown export (row 2068, ThinkRail parity)

`packages/shared/src/plan-stepper.ts` is the pure model for a plan view header: Build (done/total), Review
(reviewed/total) and PR (#N) stages, one next-action banner string, in-place reopen of a reviewed step when a
fix is requested (`reopenStepForFix`, so only the new change is re-reviewed), uncommitted paths no step owns
listed under "Outside the plan", and Markdown output (`planToMarkdown`) for copy or save. Clean-room.

Depends on the plan rows 2026/2028 for real review state and ownership of changes; this row supplies the
model only. Not yet done: the plan panel UI, copy/save actions and the source of `reviewed` and ownership data.

Executed: `tsx --test packages/shared/test/plan-stepper.row2068.test.ts`. Not run: Electron.

## Wiring (second pass)

`PlanStepper` (`packages/ui/src/v4/PlanStepper.tsx`, mounted in `SessionPane`) renders the header stages, the
single next-action banner, per-step Mark reviewed and Request fix, Outside the plan (changed paths no step
mentions), Refresh PR (an explicit user action through `useGitHubPullRequest`, never polled), Copy and Save as
Markdown. Review marks and reopened steps live in `planReviewStore` (localStorage). A fix request sends one
steer to the agent and shows the same step in progress with its review cleared until the agent finishes it again.

Executed: `packages/ui/test/planStepper.row2068.test.tsx` (2 pass) and the real Electron run
`thinkrail-chat-real-app-2.row2044.mjs`. Ownership of changes is by path mention in step text, not by recorded
authorship.
