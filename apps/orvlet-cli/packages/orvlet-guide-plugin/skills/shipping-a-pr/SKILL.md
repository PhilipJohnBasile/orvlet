---
name: shipping-a-pr
description: "Use when finished work on a branch needs to ship as a pull request: verify the tree is committed and clean, rebase on a freshly fetched base, remove throwaway files, reuse valid verification evidence and self-review the diff before gh pr create."
when_to_use: "Load when the user asks to open, create or ship a pull request for finished work. Not for reviewing a pull request you are not shipping."
---

<!--
SPDX-License-Identifier: Apache-2.0
Copyright 2026 JetBrains s.r.o.
Modified by Orvlet: adapted from the ThinkRail shipping-a-pr skill (SKILL.md and
creating.md, JetBrains/thinkrail at ebf5b9611c02aafb43cca936fe4e8d05d7f8997f, Apache-2.0). Reduced to
the pre-PR gates and PR creation; the other phases, ThinkRail plan tools and workspace paths were
removed, the body draft moved out of the repository, and Orvlet's approval rules were added.
-->

# Shipping a PR

Ship finished work as a pull request. Everything that mutates the remote (push, `gh pr create`) needs
the user's request or approval; this skill never replaces Orvlet's tool approvals. If the work itself is
not finished, finish it first.

## Observed, never assumed

Git and GitHub state changes under you: the base moves, and your own cleanup dirties the tree you just
checked. So:

- **Verify at the point of action.** Re-check the exact state a push or `gh pr create` consumes
  immediately before running it. A gate passed earlier does not survive later edits.
- **Keep verification tied to the final tree.** Reuse exact prior results while their inputs are
  unchanged; run only checks that are missing or invalidated by later code, configuration, dependency,
  base or conflict-resolution changes.
- **Fetch, don't remember.** `git fetch` before reasoning about the base.

## Gates: all five pass before `gh pr create`, in this order

1. **Committed, clean worktree.** `git status --porcelain` is empty. Uncommitted or untracked work will
   not reach the PR, and the rebase below needs a clean tree.
2. **Fresh base.** `git fetch origin`, then rebase onto the base branch (default `origin/main`).
   Resolve conflicts now, not after review starts.
3. **Clean branch.** Remove throwaway artifacts: repro tests, capture scripts, scratch files, test
   output directories. Read `git log --oneline <base>..HEAD` and `git status --short` as the reviewer
   will; every file in the diff must be explainable in one line.
4. **Verification evidence.** Collect the exact checks already run during development, reuse results
   whose covered inputs are unchanged, and run only missing or invalidated project checks. Do not rerun
   a passing command merely because PR creation started. Report the exact commands and results in the
   body's Testing section; a project with no checks is reported as exactly that, never as verified.
5. **Self-review.** Re-read the full diff (`git diff <base>...HEAD` plus the working tree) as a
   reviewer: no silent lint or type suppressions, no comment creep, no half-migrated patterns, no
   leftovers. Fix what you find.

Red flags (a gate is being rationalized away): "creating a PR means rerunning everything"; "that
earlier result probably still applies"; "the rebase can wait until review starts"; "that file is
probably fine".

## The PR

- **Title**: `scope: imperative summary`.
- **Body**: if the repository has a pull request template, preserve its sections, order and every
  checklist item, replace prompts with concrete content and tick only checks actually completed.
  Otherwise use `## Summary` (what and why), `## Changes` and `## Testing` (exact commands and results,
  never a bare "tests pass"). Write the body to a temporary file outside the repository and pass it with
  `--body-file`; never inline a long body.
- **Stabilize, push, then create.** If gates 3 to 5 edit the tree, commit and repeat them against the
  new head. Push only when a pass makes no further edits and `git status --porcelain` is empty now:
  `git push -u origin <branch>` (`--force-with-lease` only when the remote branch exists and was
  rebased), then `gh pr create --base <base> --head <branch> --title "..." --body-file <file>`; add
  `--draft` only when the user asked for a draft. If `gh` is missing or signed out, say so and give the
  prefilled compare URL instead.

## After the PR exists

Read the file for the phase you are in; do not load the others.

- **Checks and merge state** (after `gh pr create` or any push to the PR): `checks.md`. Snapshot once by
  default; watch and fix only when the user asks for remote completion.
- **Behind or conflicted** (`BEHIND`, `DIRTY`, or the user asks to update the branch): `syncing.md`. Fetch,
  rebase or merge to match the PR's history, read both sides of conflicts, rerun only invalidated
  checks, `--force-with-lease` only from a clean tree.
- **UI-visible change**: `screenshots.md`. Same-scenario before and after captures on a review-only
  `review-assets` ref, linked from the existing PR body by commit-pinned URLs.
