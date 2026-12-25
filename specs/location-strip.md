# Location strip

Ledger row 2067 (JetBrains ThinkRail, clean-room from the published behaviour only).

The workspace header shows a captioned location strip next to the task title when the window is
wide (container width `82rem` / `~1312px` and above so standard 1440px windows keep breadcrumbs,
task title and action controls uncrushed): **Project**, **Workspace**, **Branch** (with `from <base>`
in the caption when the base is known and differs from the branch), **Remote** and
**Pull request**. Each value sits under a small caption using semantic `text-ui-*` typography, and
step buttons use `shrink-0 whitespace-nowrap` so labels never clip mid-word.

## Next step

`packages/ui/src/location-strip/locationStripModel.ts` is a pure derivation:

- Remote segment: `Sync` when behind the remote (never a force; no pull command is run),
  `Publish` when the branch is not published and has commits beyond its base, `Push N` when
  published and N commits ahead, otherwise no step.
- Pull request segment (only when the pull request is known, `null` meaning none): with no
  pull request and commits beyond the base, `Open PR`; with an open pull request, in order
  `Fix with agent` (failing checks), `Ready for review` (draft), `Merge` (mergeable, not a
  draft, no failing checks). The first is the primary button, the rest follow it. While the
  branch is ahead, behind or unpublished the pull request has no step, because the Remote step
  comes first. A branch that is its own base gets no pull-request step. Merged or closed pull
  requests offer none.
- Checks verdict: `fail`/`cancel` is failing, any `pending` is pending, `skipping` is ignored.

## Running steps

`WorkspaceLocationStrip` runs every step from the user's click and nothing in the background:

- **Publish / Push N**: the existing `gitService.push`, then a Git refresh.
- **Sync**: `inspectBatchRepository` then `runBatchRepository` with action `pull`, which is
  fast-forward only, refuses a dirty tree and never rebases or forces (specs/git-batch.md).
- **Open PR**: opens the existing Create pull request confirmation (title, body, base, draft);
  nothing is created without that confirmation.
- **Fix with agent**: `getFailingChecksDraft`, then the text goes to this task's composer unsent
  (the new-task draft when that composer is not open), as in Fix in Checks.
- **Ready for review**: `markPullRequestReady` (`gh pr ready`, or the token GraphQL mutation).
- **Merge**: a per-merge dialog names the pull request, branches, method and head commit; the Host
  then re-reads the live head and checks and applies the exact-head readiness policy before
  `gh pr merge --match-head-commit` (specs/github.md "Merge from the location strip").

The Pull request value comes from the same read the Git pane makes (`getGitHubStatus`,
`getPullRequest`, `getPullRequestChecks`) but runs without the 60 s interval: once when the branch
is published, and again when ahead/behind change or a step finishes. Without a configured GitHub CLI
or token the Pull request segment is not shown. Branch caption "from <base>" and the commit count
beyond the base come from `getBranchComparison`. Failures toast and log without private data.
Remote workspaces do not mount the strip, since a path alone is not a remote workspace identity;
identity is passed on every call regardless.

## Base of a published branch (real-run finding, row 2067)

A feature branch that was published with `git push --set-upstream` tracks its own remote ref, so
the upstream says nothing about where a pull request goes: measured against it the branch is
"its own base" and the Pull request segment would never offer Open PR, Ready for review or Merge.
`getBranchComparison` therefore adds `defaultBase` (`{ ref, commitsAhead }`) **only** when the upstream
is `<remote>/<branch>`: `ref` is the remote's default branch (`refs/remotes/<remote>/HEAD`, else
`<remote>/main`, else `<remote>/master`) and `commitsAhead` counts `ref..HEAD`. The strip then uses
`defaultBase.ref` as the base (caption "from <ref>") and `commitsAhead` as the commits beyond the
base. It is `undefined` when the upstream is another ref (that ref already is the base) and `null` when
the branch is the default branch itself or no default branch ref exists (the branch stays its own
base; nothing is guessed). The comparison is read again when the branch becomes published.
Tests: `packages/services/test/gitBranchComparisonDefaultBase.row2067.test.ts` (4 pass, real
repositories). Real-app proof of the steps against GitHub is in the row 2067 receipt.

## Remaining

Project and Workspace values are labels, not switcher menus; below the `82rem` container width the
whole strip is hidden rather than dropping segments one by one.

## Executed

- `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/locationStrip.row2067.test.tsx`: 6 tests, 6 pass.
- `pnpm exec tsc -b packages/ui`: no errors.

## Not run

Real Electron header, live GitHub PR data, a model run.

## Real-app run (second pass)

`thinkrail-shell-real-app.mjs` ROWS=2067 with SCENARIO unpublished, behind and ahead: captioned segments, Publish, Sync and Push 1 against a local bare remote, all passing. The pull-request steps are proven with fake services and with the real GitHub service against a fake `gh` (`githubStripSteps.row2067.test.ts`, 3 tests); a real GitHub run needs the owner's repository and credentials, because the app's login-shell PATH reaches only the owner's own `gh`.

## Worktree list (row 2488)

Appearance → **Worktree list in the header** (`appearancePreferences.worktreeList`, `automatic` by default,
`always`). In `automatic` nothing changes: worktrees are listed in the Git pane only. In `always` the strip
adds a **Worktree** segment in a repository: the current worktree (its branch, or its folder when detached),
"· N worktrees" when there are several, and a click on it lists them (branch, folder when it adds
information, "This project" on the current one, **Open** on the others through the same
`requestOpenWorktreeTask` the Git pane uses; remote projects and missing worktrees get no Open). A bare
checkout is not listed. The list is read when the segment appears and when its caption is clicked: no polling.
An unknown stored value reads as `automatic`; other appearance preferences are untouched.
Tests: `packages/ui/test/worktreeSegment.row2488.test.ts`.
