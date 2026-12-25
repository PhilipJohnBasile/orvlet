# GitHub pull request review inbox

## Goal

The Git Graph Pull requests view can show the current repository's open pull requests in three
viewer-scoped inboxes: review requested from the current user (including a team request GitHub
associates with that user), assigned to the current user, and authored by the current user. The user
can switch between a flat list and a stacked view. In the review-requested inbox, the user can open
the changed-file list and see GitHub's current per-file viewed state.

The inbox never checks out, changes, approves, comments on or otherwise mutates a pull request by
itself. The one thing it can change is the signed-in user's own **viewed** mark on a file, and only
when the user clicks it (below). The existing repository state tabs and their behavior remain
available.

## Ownership and request timing

- The owning workspace Host runs the GitHub adapter in `packages/services/src/git/githubService.ts`.
  The UI calls it only through `IGitService`; credentials never enter renderer state.
- The review inbox loads when the Git Graph Pull requests view opens, when the user changes inbox
  filter, or when the user presses Refresh. It does not poll.
- Per-file viewed states load only after the user expands that pull request's changed-file list.
  Results are transient UI data and are discarded when their workspace/service owner changes.
- Requests use the existing GitHub CLI or saved-token selection and error model. A failure stays
  visible as an error; unavailable viewer state is never displayed as “unviewed”. No additional
  credentials or OAuth scopes are invented.

## Filtering

- **Review requested** uses GitHub's viewer-aware review-requested search, which covers a direct
  request to the viewer and a request to a team GitHub associates with the viewer.
- **Assigned to me** uses the authenticated viewer's assignee filter.
- **Authored by me** uses the authenticated viewer's author filter.
- All inboxes contain open pull requests only and are limited to the 100 most recently updated
  results, matching the existing project pull-request list bound.
- Results include the current PR identity, author, head and base branches, review decision and
  update time needed by the existing list row and stack projection.

## Viewed-file markers

The Host reads the authenticated viewer's `PullRequestChangedFile.viewerViewedState` using GitHub's
GraphQL API. It preserves `VIEWED`, `UNVIEWED`, and `DISMISSED` as distinct states. The interface
shows a summary count and each file's state. `DISMISSED` means the file changed since it was last
viewed; it is not counted as viewed. Read failures leave no fabricated per-file state and can be
retried only by the user's next explicit file-list expansion.

### Marking files viewed (row 1780)

In the expanded changed-file list each file has **Mark as viewed** (for an unviewed or dismissed file)
or **Mark as unviewed** (for a viewed one). The click calls `IGitService.setPullRequestFileViewed({
workspacePath, workspaceIdentity?, number, path, viewed })` on the owning Host, which reads the pull
request's GraphQL id (`OrvletPullRequestId`) and sends one `markFileAsViewed` or `unmarkFileAsViewed`
mutation with `pullRequestId` and `path` through the user's gh or the saved token, with the same
transport and error model as the reads and no retry. The path is sent as a raw string (`gh -f`), never
`-F`, so a path starting with `@` is not read as a file. A path that is empty, longer than 4,096
characters or has a NUL or line break, and a pull request number that is not positive, are refused before
any request. On success the row shows the new state (`VIEWED` or `UNVIEWED`) and the "N of M viewed"
count follows; on failure the row keeps its old state and the error is shown. While a mark is in flight
that file's button is disabled; a late answer for a replaced owner is ignored. Nothing else is written.

## Stack summary (row 1780)

An expanded pull request that belongs to a stack (the rule below, within the current inbox result set)
shows a **Summary** with "Part of a stack with N other pull requests" and one line per related pull
request: its number and title, **Diff** (`<pull request address>/files`) and **Checks**
(`<pull request address>/checks`), nearest the base first. The links open GitHub in the browser; Orvlet
reads nothing more. A pull request outside any stack, or whose stack is ambiguous, has no summary.

## Stacked view

Within the current inbox result set, a pull request is a child when its base branch uniquely matches
the head branch of another listed pull request whose head is in the repository being reviewed.
Pull-request identity in this projection is the base repository name with owner (case-insensitive)
and the PR number. Numbers are repository-local: unrelated PRs with the same number remain distinct
in parent links, traversal, and the unstacked group. The head repository does not replace the base
repository as the PR identity; it is used only to match a parent head branch to a child base branch.
A valid fork-to-base link may therefore connect same-number PRs from different base repositories.
If repeated records of one qualified PR identity disagree on their base branch, head branch, or
case-insensitive head repository, that identity is ambiguous. None of those records participates
as a stack parent or child; all original records remain in the unstacked group. Unrelated valid
chains remain eligible. Identical repeated stack metadata is not deduplicated or guessed, and
existing multiple-parent/multiple-child ambiguity rules still apply.
Unique parent chains are shown together from base outward. Branch-name collisions, cycles, and
parents outside the current result set are not guessed; those pull requests remain in the unstacked
group. Stack layout changes presentation only and never mutates its input objects or changes a
branch, checkout, or pull request. No service, state, credentials, or approval owner changes.

## Verification boundary

Service and rendered-view tests use fake GitHub CLI output and fake GraphQL responses. They verify
argument/request filtering, mapping of all three viewed states, marking and unmarking, the stack summary
links and stack presentation without contacting GitHub
(`packages/services/test/githubReviewInbox.v153.test.ts`, `githubFileViewed.row1780.test.ts`,
`packages/ui/test/gitPullRequestsReviewInbox.v153.test.tsx`,
`gitPullRequestsViewedAndStack.row1780.test.tsx`). A successful fake-transport test is not evidence of real GitHub or GitHub
Enterprise acceptance; those remain a separate owner-run gate.
