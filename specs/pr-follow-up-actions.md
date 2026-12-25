# PR follow-up actions, merge preferences and status cache (rows 2065, 2066, 2109)

Status: built and proven in the source app (rows 2065, 2066, 2109).

## Built (`packages/ui/src/git-action-menu/`)

- `pullRequestFollowUps.ts` (row 2065): `derivePullRequestFollowUps` returns **Push updates (N)** for an
  open pull request with N unpushed commits, **Mark ready for review** for a draft, **Reopen pull
  request** for a closed one and **Delete remote branch** after merge or close while the branch is still
  published. When origin has commits the checkout lacks it returns only **Branch diverged** (never a
  push). `syncCommand` yields `git pull --rebase origin <branch>` only for shell-inert branch names, and
  `integratePrompt` writes composer text that asks the agent to integrate without force-pushing.
- `mergePrefs.ts` (row 2066): `allowedMergeMethods` (repository-allowed methods in squash, merge, rebase
  order; all three when none were reported), `defaultMergeMethod` (remembered method when allowed, else
  the first allowed), `loadMergePrefs`/`saveMergePrefs` over injected per-viewer storage keyed by project;
  invalid stored values are dropped and blocked storage is ignored.
- `gitStatusCache.ts` (row 2109): `createGitStatusCache` keeps at most 32 entries keyed by workspace,
  scope and target ref, least recently used evicted first, an older slow request never overwrites a newer
  answer, a vanished-commit rejection drops the entry, `forgetWorkspace` drops a removed workspace.

## Wired

- `PullRequestFollowUpBar.tsx` (mounted in the Git pane's Pull request section under the PR header): the actions of
  `derivePullRequestFollowUps`. **Push updates (N)** calls `IGitService.push`; **Mark ready for review**,
  **Reopen pull request** and a confirmed **Delete remote branch** call `markPullRequestReady`, `reopenPullRequest`
  and `deleteRemoteBranch` (GitHub CLI; reopen and delete also over a saved token; ready needs the CLI). **Merge…**
  appears for an open, non-draft pull request that is level with origin and opens `MergePullRequestDialog`.
- The merge dialog reads `getMergeOptions` (the repository's allowed methods and whether GitHub deletes the branch
  itself), shows only allowed methods, preselects the remembered one (else squash, merge, rebase order), names the
  base branch, remembers method and **Delete the branch on GitHub after merging** per project (browser storage),
  merges with `gh pr merge --match-head-commit=<head>` and then deletes the branch through `deleteRemoteBranch`
  when asked and GitHub does not do it. The diverged state shows **Branch diverged**, the copyable
  `git pull --rebase origin <branch>` (only for shell-inert names), **Ask agent to integrate** (composer text) and
  no push.
- `useRevisionScope` reads through a module-level `createGitStatusCache`: a scope read before in the window is
  ready on first paint and then refreshed; a vanished-commit error drops the entry.
- The Git summary refreshes after push, ready, reopen, merge and delete (`onRepositoryChanged`).

## Verification

`packages/ui/test/prFollowUpActions.test.ts` (4 tests, pure modules), `packages/ui/test/reviewScopeCache.row2109.test.tsx`
(rendered hook: first-paint seed, refresh, vanished-commit drop) and the real Electron run
`tests/fixtures/pr-follow-ups-real-app.row2065.mjs` with the stateful fake `gh` `tests/fixtures/fake-gh-pr-state.mjs`.
