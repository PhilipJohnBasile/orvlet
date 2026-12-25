# GitHub pull request stacks: native merge and rebase

Ledger row 3049. Extends `specs/git-branch-stacks.md` (local stacks, opening a chain of pull requests)
and `specs/github-review-inbox.md` (the stacked view). A *stack* here is a chain of open pull requests
where each layer's base branch is the previous layer's head branch, as `buildPullRequestStacks` finds
it in the review inbox.

## Merge up to a layer

In **Git Graph → Pull requests → Review inbox → Stacked view**, every open layer has **Merge stack to
here…**. One dialog lists, in order:

- the layers that **merge**: the chosen pull request and every open layer below it, lowest first;
- the layers that are only **rebased**: the open layers above it;
- the merge method, limited to the methods the repository allows (`getMergeOptions`).

One confirmation runs `mergePullRequestStack` in the Host. It never touches the local checkout.

1. For each merging layer, lowest first: a layer above the first is moved onto the lowest layer's base
   branch (`retargetPullRequestBase`: `gh pr edit --base`, or the REST API with a saved token), then
   merged through `mergeConfirmedPullRequest`, the same exact-head, required-checks and readiness path
   as a single merge. GitHub's branch rules, required reviews and merge queues therefore still decide.
2. After a merge command is accepted the Host re-reads the pull request. If it is not `merged` the
   repository uses a merge queue: the layer is `queued`, and the run stops there.
3. The layers above are rebased bottom-up: the first is retargeted onto the same target branch, then
   each is rebased with GitHub's update-branch API (`update_method=rebase`, `rebasePullRequestBranch`).

## Partial failure

The first layer that cannot finish stops the run. Its outcome is `failed` (with GitHub's message) or
`queued`, and every later layer is `skipped` with the reason. The result lists each layer as `merged`,
`rebased`, `queued`, `failed` or `skipped`; `complete` is true only when all are merged or rebased.
Nothing retries and nothing is merged twice. A refresh of the list follows the run.

## Limits

- GitHub only; branch stacks of other hosts keep their own rows.
- Local branch stacks stay authoritative when the host has no native stack support: this action is only
  offered for stacks found from pull request bases, and it never rewrites local branches.
- Rebasing replays a lower layer's commits onto the target; if the lower layer was squash-merged the
  rebase can conflict. GitHub reports that and the layer is `failed`; resolve it on the branch.

## Verification

- `packages/services/test/pullRequestStackMerge.row3049.test.ts`: order, retarget, queue, refusal,
  skipped layers.
- `tests/fixtures/pull-request-stack-merge-real-app.row3049.mjs`: Electron against a stateful fake `gh`.

## Native stack auto-merge from the merge dialog (row 3297)

The merge dialog's auto-merge confirmation offers an unchecked "Include the pull requests stacked on this one (GitHub native
stack auto-merge)" option. When checked, the request carries `includeStack: true` to `enablePullRequestAutoMerge`, which sends the
GraphQL `includeStack:true` input (the `gh pr merge --auto` shortcut is bypassed because it cannot carry the input); when the
host rejects the input the service fails with "This GitHub host does not support native stack auto-merge." instead of silently
enabling a single pull request. The option is never preselected, and the
headSha pin and repository default commit message behave as for a single pull request.
