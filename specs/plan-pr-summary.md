# Plan completion summary as the pull request description

## Goal

When the agent has finished its whole plan it writes one summary of the work in the form `## Summary`, `## Changes`,
`## Testing`, with each step's verification, and the Git pane's **Create pull request…** uses it as the pull request
description. Clean-room from the behaviour described by JetBrains ThinkRail 0.2.0 (no upstream code). Related: draft
descriptions (`specs/commit-and-pr-instructions.md`), plan-step commits (`specs/auto-commit.md`, "Plan steps") and row 935/1874.

## The tool

`WritePlanSummary { summary }` (`packages/shared/src/plan-summary.ts`, contracts `tools/plan-summary.ts`, core
`tool/handlers/plan-summary.ts`). Full profile only; read-only, no approval, changes no file. It reads the session's plan
(`TodoWrite` state) and refuses:
- no plan in the session;
- a plan with any step not `completed` ("The plan is not done: n of m steps remain (…)");
- a summary that is not exactly `## Summary`, `## Changes`, `## Testing`, in that order, once each, with nothing before the
  first heading, every section non-empty, at most 16,000 characters (a heading inside a code fence is text);
- a `## Testing` section with fewer list items (`-`, `*`, `+` or `1.`) than the plan has steps: each step's verification is
  one item.
Success answers with the step and item counts and the suggested title, and tells the agent that Create pull request uses the
text (and that it should pass it as the body when it opens the pull request itself). The text stays in the call's input in the
conversation; nothing else stores it.

## Create pull request

`GitPanePullRequest` reads the task's newest valid, successful `WritePlanSummary` call from the task's session projection
(`useTaskPlanSummary`, the same lease mechanism as the Review pane's Last turn scope; `findPlanSummary` re-validates the form).
**Create pull request…** then opens with the summary as the description, the title from the first sentence of the Summary section
(at most 72 characters) and the note "Description from the plan summary the agent wrote when the plan was done. Edit it before
creating." Everything stays editable; **Generate** still drafts with the model; creating posts the text unchanged. Without a
summary the dialog starts empty as before. Orvlet still never pushes, and nothing is posted until the user confirms.

## GitHub CLI seam

`ORVLET_GH_BINARY` (an absolute path) names the GitHub CLI used by the Host, like `ORVLET_GIT_BINARY` for Git
(`specs/github.md`). Acceptance fixtures use it to run a recording fake.

## Limits

- Only the Git pane's Create pull request uses the summary; the finish-worktree-task draft pull request and a pull request the
  agent opens with `gh` use it only when the agent passes it.
- A task whose summary scrolled out of the loaded conversation window is not found.

## Verification

Executed (row 2034, 2026-10-26, branch `work/trG`; exact commands and counts in `docs/parity-workstreams/receipts/thinkrail-20261026/row2034/README.md`):
- `packages/shared/test/plan-summary.row2034.test.ts` 4 of 4; `apps/orvlet-cli/packages/core/test/plan-summary.row2034.test.ts` 3 of 3; `packages/ui/test/planSummaryPullRequest.row2034.test.tsx` 2 of 2.
- Real Electron run: `lane.sh app tr2034 -- node --import tsx tests/fixtures/plan-summary-pr-real-app.row2034.mjs` PASSED, 3 checks (unfinished plan and missing verification refused then recorded; Create pull request opened with the summary, title and note; the fake gh received exactly that text as the body with the title, `--draft`, base and head).

Not run: a real model writing the summary; a real GitHub pull request (the fake gh recorded the call); a remote workspace.
