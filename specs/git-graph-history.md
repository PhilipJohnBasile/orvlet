# Git graph history, commit changes, commit and push

## Behavior and ownership

The Git graph dialog (opened from the branch switcher) lists the repository's visible history:
`HEAD`, local branches, tags and remote branches, in date and topological order, 50 commits per page
with **Load more**. Each row shows the commit's lane in the graph, subject, refs, author and time.
Selecting a commit expands its detail: subject, refs, full hash, author, date and parents.

**Commit changes.** The expanded detail has **Show changes**. It asks the workspace's Host for the
commit's diff against its first parent (`IGitService.getRevisionReviewDiff` with the commit hash as
the target, the same read-only `rev-parse`/`diff` path `/review <commit>` uses; nothing is fetched
or written) and lists each changed file with its kind, added and removed line counts and its
unified diff. Binary files show "Binary file" instead of a diff. A diff larger than the review
limit says that later files were left out. A failed read shows the error in place; selecting
another commit discards a result that arrives late. The detail component receives the loader from
the dialog, which binds it to the dialog's `gitService`.

The workspace's Host owns every Git read and write through `IGitService` (`createGitService`, the
Git CLI through argument arrays). The renderer keeps only the loaded page, the selection and the
per-commit request state.

**Commit, push and branch switch** (the Git action menu and the branch switcher): the commit dialog
stages the selected paths, then commits exactly those paths (`stagedOnly` unless the user includes
unstaged changes); an empty message is refused. Push uses the tracking branch, or sets the upstream
on the branch's remote the first time. Switching refuses an empty branch name and reports "no
change" when the branch is already checked out; creating a branch switches to it.

## Verification

- `tests/git-commit-push-history.test.ts` (real `createGitService`, temporary repository with a
  local bare remote, the user's global and system Git configuration ignored): commit of selected
  staged paths leaves other files uncommitted, empty message refused, first push sets the upstream
  and the bare remote receives the commit, a later push uses it; switching and creating branches;
  history with refs and parents, paging that returns every commit once, the graph layout drawing a
  merge's second parent in another lane, and a commit's diff.
- `packages/ui/test/gitGraphCommitDetail.test.ts`: the rendered commit detail loads and lists the
  changes of a real commit through the real Git service, shows a load failure, and ignores a late
  result after the selection changed.

## Git hardening

Orvlet's own Git here is hardened as described in `specs/git-hardening.md`. The graph and history queries run at `read`; `log` and `show` always get `--no-ext-diff --no-textconv --no-show-signature`. Cherry-pick, revert, rebase and hunk-pick commits are `user-action`.
