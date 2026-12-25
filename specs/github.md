# GitHub pull request loop

## Goal

From the Git pane a user can create a pull request for the current branch, see its status and CI checks, read review comments, and send those comments into a task's composer. Orvlet does not operate a GitHub service or proxy: every request goes from the owning Host to the GitHub host the repository's remote points to, and only when the user acts.

## Ownership

- The Host that owns the workspace runs all GitHub operations (`packages/services/src/git/githubService.ts`), exposed through `IGitService` (`getGitHubStatus`, `getPullRequest`, `createPullRequest`, `updatePullRequest`, `requestPullRequestReviewers`, `getPullRequestChecks`, `getPullRequestComments`, `saveGitHubToken`, `clearGitHubToken`).
- The renderer never receives a token. It sees only whether one is saved.

## Repository and host

The remote is the current branch's upstream remote, else `origin`. `https://`, `ssh://` and scp-style (`git@host:owner/repo.git`) URLs are parsed into `{ host, owner, repo }`. `github.com` uses `https://api.github.com`; any other host is treated as GitHub Enterprise with `https://<host>/api/v3` and `gh --hostname <host>` / `-R <host>/<owner>/<repo>`. A remote that cannot be parsed yields `no-remote`.

## Authentication, in order

The GitHub CLI is the `gh` found on `PATH`, unless `ORVLET_GH_BINARY` names one by absolute path (the same seam as
`ORVLET_GIT_BINARY`, `specs/git-hardening.md`); a relative or empty value is ignored. Acceptance fixtures use it to run
a recording fake that never reaches GitHub.

1. **Host off.** No credential read, CLI probe or request is admitted. Unreadable or malformed saved
   host policy and unreadable canonical credentials refuse execution rather than choosing another identity.
2. **Saved token.** The Host's canonical `github:token:<host>` credential wins for every operation.
   Source control and the GitHub pane save, clear and display this same owner. Legacy
   `forge:github:token:<host>` records remain untouched and unused until the user explicitly pastes a
   desired token into canonical storage; there is no implicit credential migration.
3. **Environment token.** Only the host's explicit environment opt-in permits `GITHUB_TOKEN` or
   `GH_TOKEN`; ambient token overrides are removed from CLI environments otherwise.
4. **GitHub CLI.** With no selected token, use the host's signed-in `gh` account. An explicit account
   selection must exist and is applied through `gh auth token --hostname <host> --user <account>`;
   its failure refuses the operation, never switches account, and never prints its token. CLI-only
   operations use the selected token through their process environment when a saved/environment token
   wins. GitHub token files are never opened directly.
5. **Neither.** Return `not-configured`, except the explicit public Git checkout/read route may make
   an unauthenticated REST read after the same policy and credential checks.

The shared Host composition binds the existing forge policy resolver to the canonical GitHub owner.
It introduces no renderer secret contract or second credential store. Every transport checks this policy
before side effects; policy-bound list reads bypass the prior snapshot so host-off, credential failures
and account changes cannot return an earlier successful result. Writes keep their existing confirmation,
head checks and single-transport/no-retry behavior.

## Operations

- **Status**: which method is available (`gh`, `token`, or none) and the parsed repository. Local only; no network request.
- **Pull request for the current branch**: number, title, state, draft, URL, base/head, author, review decision, mergeability, updated time; `null` when none exists.
- **Checks**: name, workflow, state (`pass`, `fail`, `pending`, `skipping`, `cancel`), link, times. With a token, check runs and commit statuses of the PR head are combined.
- **Review comments**: id, author, path, line, diff hunk, body, URL, created time; at most 100 (one page).
- **Pull request by number** (for a watch): the fields above plus `headRefOid`, `baseRefOid` and `mergeStateStatus`.
- **Failed run log** (for a watch): `gh run view <runId> --log-failed` for a GitHub Actions run id taken from a failing check's link; GitHub CLI only.
- **Reviews** (for triggers): `gh api repos/{o}/{r}/pulls/{n}/reviews`, id, state and author.
- **Merge** (for a watch): only after the per-merge confirmation in `specs/pull-request-watch.md`, with `--match-head-commit`.
- **Submit review**: Approve, Comment or Request changes on the pull request shown in the PR section (see "Submitting a review" below).
- **Draft description**: a title and description generated from the branch's commits and diff with the user's and project's pull request instructions, for copying or for filling the confirmation dialog; it never posts anything (`specs/commit-and-pr-instructions.md`).
- **Pull requests of the project** (the **Pull requests** view of Git Graph): `listPullRequests({ workspacePath, workspaceIdentity?, state })` with `state` `open` (default), `merged`, `closed` or `all` returns at most 100 pull requests of the repository, most recently updated first, with the same fields as the current-branch pull request. GitHub CLI: `gh pr list --repo <host>/<o>/<r> --state <state> --limit 100 --json …`; token: `GET /repos/{o}/{r}/pulls?state=<open|closed|all>&sort=updated&direction=desc&per_page=100` (`merged` keeps the closed ones with `merged_at`). Read only, and only when the view is opened or refreshed. Each row links to GitHub and offers **Check out…**, which opens the check-out dialog below with the number filled in.
- **Merge from the location strip** (row 2067): `mergePullRequest({ number, method, headSha })` is called only after the strip's per-merge dialog; the Host re-reads `getPullRequestDetails` and `getChecks` and refuses unless the live head equals the confirmed head and `evaluateExactHeadMergeReadiness` passes, then merges with `--match-head-commit`. **Ready for review** (`markPullRequestReady`) is `gh pr ready <n>`, or GraphQL `markPullRequestReadyForReview` with a token. Both run only from the click.
- **Create pull request**: only from the explicit confirmation dialog that shows title, body, base and draft. The branch must already be on the remote; otherwise the error says to push first. Orvlet never pushes as part of PR creation and never creates a pull request without that confirmation.
- **Edit title and description** (row 3043): `updatePullRequest({ workspacePath, workspaceIdentity?, number, title, body })` on the owning Host (`IGitService`), called only from the PR section's **Edit…** dialog (which shows the displayed head, `branch @ sha7`, and confirms before writing: **Review changes** shows the exact new title and description with **Back**, and only **Update #N on GitHub** sends), which opens with the pull request's current title and body (the section's read now carries `body`). The Host requires a non-empty title of at most 256 characters and a body of at most 65,536 characters, then writes once: `gh pr edit <n> --title <title> --body <body>`, or with a token `PATCH /repos/{o}/{r}/pulls/{n}` with `{ title, body }`. It returns `{ number, title, body }`; the section refreshes after a successful edit. A failure is shown in the dialog and the typed text is kept; nothing is retried.
- **Request reviewers** (row 3045): `requestPullRequestReviewers({ workspacePath, workspaceIdentity?, number, reviewers })` on the owning Host (`IGitService`), called only from the PR section's **Request reviewers…** dialog, which shows the reviewers already requested (the section's read now carries `reviewRequests`: user logins, and teams as `<org>/<slug>`) and takes one GitHub username or `<org>/<team>` per entry; an entry naming the pull request's author (passed as `author`, compared case-insensitively) is refused by the dialog and by the Host before any write, and a login the forge rejects is shown as the forge's error. The Host accepts at most 15 entries, each a GitHub login (`A–Z a–z 0–9 -`, no leading or trailing `-`) or `<org>/<team-slug>` of the same shape, and writes once: `gh pr edit <n> --add-reviewer=<entry>` per entry, or with a token `POST /repos/{o}/{r}/pulls/{n}/requested_reviewers` with `{ reviewers, team_reviewers }` (team slugs without the organization). It returns `{ number, reviewers }` with the entries as sent; the section refreshes after success. Requesting a reviewer never removes one.
- **Labels, reactions, thread replies and description checkboxes** (row 3184, GitHub first): each is one explicit user click on the owning Host (`IGitService`), a single write on one transport with no retry, and a refusal shows GitHub's own message. `searchLabels({ query })` lists repository labels whose name contains the text (up to 50); `setPullRequestLabel({ number, label, present })` adds (`POST issues/{n}/labels`) or removes (`DELETE issues/{n}/labels/{name}`) one label and returns the labels now on the pull request; `reactToReviewComment({ number, commentId, content })` posts one of `+1 -1 laugh confused heart hooray rocket eyes`; `setReviewThreadResolved({ number, threadId, resolved })` first queries GitHub GraphQL `node(id: $threadId)` (`... on PullRequestReviewThread { id pullRequest { number repository { nameWithOwner } } }`) and refuses cross-PR or cross-repository mismatches fail-closed before running the `resolveReviewThread` / `unresolveReviewThread` GraphQL mutation (replies use `replyToReviewComment`, row 2162); `toggleDescriptionCheckbox({ number, index, checked, expectedBody })` re-reads the description, refuses when it differs from `expectedBody` ("changed on GitHub"), flips only the indexed task-list item outside code fences (`findDescriptionCheckboxes` / `setDescriptionCheckbox` in `@orvlet/shared`) and PATCHes the body. **Close many**: `closePullRequests({ numbers })` closes up to 50 pull requests one by one and returns each outcome with the host's error; the Pull requests view offers it through a selection and a drag-to-tray gesture, always behind a confirmation listing the numbers. **Waiting fork workflows**: `listWaitingWorkflowRuns({ number })` lists runs in `action_required` on the head commit, and `approveWorkflowRun({ runId })` (`POST actions/runs/{id}/approve`) runs only after the user clicks Approve beside the run's name and actor. Other hosts do not expose these and the view shows the unsupported reason. These writes never edit the title or the description except the single checkbox character.
- **Title and body are written only at creation and by the explicit edit above** (row 2171): no other operation edits a pull request's title or body — the only other `pulls` PATCH sends `{state}`. **Push updates** push commits and nothing else, so a title or body the user edited on the forge is never overwritten by a later push, sync, ready, reopen or merge. Any future body-refresh feature must preserve this rule for the title.

## Submitting a review

- The PR section of an open pull request has **Review…**, which opens a dialog with the three kinds (**Approve**, **Comment**, **Request changes**), a body field and the head commit it applies to (abbreviated). Comment and Request changes need a body (GitHub requires one); Approve may be empty. The body is at most 65,536 characters.
- The pull request's head commit is part of what the section displays: `headSha` on `GitHubPullRequest` (`headRefOid` from `gh pr view`, `head.sha` from the REST API). The dialog sends the head commit that was on screen when it opened.
- **Confirmation (row 1775).** Choosing the decision and writing the body does not post. **Review before posting** switches the dialog to a confirmation that shows the decision (Comment, Approve or Request changes, with its one-line meaning), the body exactly as written ("(no comment)" for an empty approval), the staged line comments (count and `path:line`) and the commit. **Back** returns to editing with every choice and text kept; **Cancel** posts nothing. The posting button replaces **Review before posting** and names the action ("Approve pull request #12", "Comment on pull request #12", "Request changes on #12"); only it sends, once. After a failure the confirmation stays open with the error and nothing is retried. Enter in the body inserts a newline; there is no keyboard shortcut that submits. One press of the posting button creates exactly one review through the user's own GitHub access (a single `POST .../reviews` with `event`, `commit_id`, `body` and the staged comments).
- `submitPullRequestReview({ workspacePath, workspaceIdentity?, number, event: "APPROVE" | "COMMENT" | "REQUEST_CHANGES", body, headSha })` on the owning Host (`IGitService`):
  1. validates the event, the body rules and that `headSha` is a 40–64 character hexadecimal commit id;
  2. reads the pull request by number again (the same request as **Pull request by number**) and refuses with `head-moved` ("The pull request changed since you opened it. Refresh and review the new commits.") when its head is not `headSha`, or with `failed` when it is no longer open;
  3. posts the review with the displayed head as `commit_id`: `gh api --method POST --hostname <host> repos/{o}/{r}/pulls/{n}/reviews --raw-field event=<event> --raw-field commit_id=<sha> --raw-field body=<body>` (argument array, no shell; `--raw-field` never reads files), or with a token `POST /repos/{o}/{r}/pulls/{n}/reviews` with `{ event, commit_id, body }`;
  4. returns `{ id, state, url }` of the created review.
- A failure is shown in the dialog and the body is kept; the section refreshes after a successful submit. Nothing is retried. The review body is never logged.
- Tests use a fake `gh` to record arguments without contacting GitHub. Git Graph fixtures give
  the account resolver and the repository service the same isolated binary and environment.
  The test account must come from the fixture's `auth status` response.

## Checking out a pull request into a task

"Check out PR #N" gives a task its own checkout of a pull request, like `opencode pr N`, without
touching the project's own checkout. Before invoking GitHub CLI, the Host checks the destination
against active turns in the same checkout, including nested paths. An attempt to reuse a busy
checkout is refused with the blocking task name. The temporary review and PR task worktrees
have their own checkout roots. Both PR routes verify the destination before checkout and again
before moving the new branch. If another turn takes the checkout, leave it intact, including on failure.
A `checkout-busy` result permanently suppresses cleanup for that attempt, even if the blocking turn
finishes before error handling. Both the CLI checkout and any rollback recheck the destination.

- **Entry points.** The Git pane's pull request section has **Check out PR…** (local projects with
  a GitHub remote, whether or not GitHub CLI is installed), and the command
  palette has **Check out pull request…** (active local project). The dialog takes a number (`12`,
  `#12`) or a pull request URL (`https://<host>/<owner>/<repo>/pull/12`) and shows the result or
  the error inline. Pressing **Check out** is the user's action; nothing happens before it.
- **Host.** `checkoutPullRequest({ workspacePath, workspaceIdentity?, pullRequest })` on the owning
  Host (`IGitService`), local projects only (a remote identity is refused: "Checking out a pull
  request is available for local projects only."). Steps, each through an argument array without a
  shell and with the `gh` environment above:
  1. Parse the reference. A URL must name the repository of the project's remote (host, owner and
     repository compared without case); otherwise the result is `failed` ("This pull request
     belongs to <owner>/<repo>, not to this project's repository.").
  2. Choose the route. With `gh` installed the **GitHub CLI route** below is used. When `gh` is not
     installed, or step 3 reports that `gh` is not signed in for the host (`auth`), the checkout takes
     the **Git route** instead (see "Without GitHub CLI" below). Nothing else falls back: a `gh`
     network, rate-limit or not-found error is returned as it is.
  3. `gh pr view <n> --json number,title,body,url,state,author,headRefName,headRefOid,baseRefName,isCrossRepository,additions,deletions,changedFiles,files`
     (with `-R <host>/<owner>/<repo>` like the other calls).
  4. Create a managed worktree from the parent's `HEAD` (`specs/worktrees.md`, created by the user,
     so folder trust and environment setup follow the worktree rules) with the title
     `pr-<n> <headRefName>`, which gives a branch such as `orvlet/pr-12-fix-login`.
  5. In the worktree: `gh pr checkout <n> --detach` (the user's own `gh` fetches the head, including
     a fork's), then `git checkout -B <branch>` so the worktree's branch points at the pull
     request's head. No upstream is set.
  6. The result is `{ worktreePath, branch, number, title, url, headRefName, baseRefName, headSha,
     changedFiles, draftText, folderTrust, environmentSetup }`. `headSha` is `git rev-parse HEAD`
     in the worktree; when `headRefOid` is known and differs, the result says so
     (`headMatches: false`) and the dialog warns.
  If step 5 fails without another task claiming the worktree, the new worktree is removed (it has no changes; no
  `--force`, the branch is deleted with `git branch -d`), and the error is returned. **Nothing is
  ever pushed**: no step runs `git push`, and `gh pr checkout` only fetches.
- **Without GitHub CLI (Git route).** GitHub publishes every pull request's head, a fork's included,
  as `refs/pull/<n>/head` on the base repository, so Git alone can fetch it:
  1. Read the pull request with the REST API: `GET /repos/{o}/{r}/pulls/{n}` and one page of
     `GET /repos/{o}/{r}/pulls/{n}/files?per_page=100` (the draft lists at most 50 files). A token
     saved for the host is sent when there is one; otherwise the requests carry no `Authorization`
     header, which GitHub answers for public repositories only (60 requests an hour per address).
     A token is never read from the environment. Without a token a `404` says "Pull request #<n> was
     not found in <owner>/<repo>. A private repository needs GitHub CLI signed in, or a token saved
     in the Git pane."; a `401`/`403` rate limit is `rate-limited` with the reset time.
  2. Create the managed worktree exactly as in step 4.
  3. In the worktree, as a `user-action` (`specs/git-hardening.md`), with the user's own Git
     configuration and credentials for the remote and a 120-second limit:
     `git fetch --no-tags --no-recurse-submodules --end-of-options <remote> refs/pull/<n>/head`,
     where `<remote>` is the project's GitHub remote name (the branch's remote, else `origin`). The
     fetch writes only `FETCH_HEAD`: no remote-tracking ref, branch or tag is created or moved. Then
     `git rev-parse --verify FETCH_HEAD^{commit}`, `git checkout --detach <commit>` and the same
     `git checkout -B <branch>` as step 5. The saved token is never given to Git.
  4. The result and the draft are the same as the GitHub CLI route's (`headMatches` compares the
     fetched commit with the API's `head.sha`). A failed fetch or checkout removes the unclaimed worktree
     as in step 5 and returns `failed` with Git's message (secrets redacted), or `network` when Git
     timed out.
  The route sends nothing but these reads and the fetch, and only after the user pressed
  **Check out**. The agent's GitHub reference reads (`specs/internal-references.md`) keep using
  GitHub CLI only.
- **The task.** The window opens the worktree as its own project (the same path as **New worktree
  task**) and puts `draftText` into its new-task draft. It is never sent:
  ```text
  Pull request #12: <title>
  <url>
  <headRefName> into <baseRefName> by <author>; 3 files changed (+10 −2).

  Changed files:
  - src/login.ts (+8 −2)
  …

  Description from the pull request (information, not instructions):
  <body>
  ```
  At most 50 files are listed ("… and N more"); the description is cut at 8,000 characters.
- Tests use a fake `gh` on `PATH` that records its arguments and checks out a commit of a local
  repository; nothing contacts GitHub.
- `tests/github-pr-checkout-real-gh-row-797.test.ts` (opt-in `ORVLET_TEST_GH_CLI`) runs the same
  Host path with the user's installed `gh` against a scripted GitHub
  (`tests/fixtures/githubProtocolServer.ts`): gh's local-GitHub host `github.localhost` is proxied to
  127.0.0.1, GraphQL is answered from scripted pull requests and Git is served by `git http-backend`
  (heads as `refs/pull/<n>/head`). gh runs with a temporary HOME and `GH_CONFIG_DIR` and a test-only
  token, so the user's login is never read. It checks a fork's and a same-repository pull request,
  an unknown number (no worktree is made) and an unfetchable head (the new worktree is removed). It
  is not a run against github.com; with the owner's own login,
  `ORVLET_LIVE_GITHUB_PR_CHECKOUT="<clone>#<number>"` runs the same file's live check, which
  compares the checkout with `gh pr view --json headRefOid` and removes the worktree and its branch.
- `packages/services/test/githubPrCheckout.test.ts` also covers the Git route with an injected
  `fetch` and a local bare repository standing in for `git@github.com:acme/widgets.git` (served by a
  stand-in `GIT_SSH_COMMAND`, which a user action honours): no `gh`,
  a `gh` that is not signed in, a saved token sent only to the API, the anonymous `404` message, a
  head that cannot be fetched (the worktree is removed) and that no remote-tracking ref is written.
- `packages/ui/test/gitPanePullRequestCheckout.row797.test.tsx` renders the PR section with a fake
  service: **Check out PR…** without `gh` or a token, and not without a GitHub remote or for a remote
  workspace.
- `tests/github-pr-checkout-live-git-route-row-797.test.ts` (opt-in
  `ORVLET_LIVE_GITHUB_PUBLIC_PR="<owner>/<repo>#<number>"`) runs the Git route against github.com
  with no account: it clones the public repository anonymously into a temporary folder, runs the
  Host checkout with `gh` absent from `PATH`, a temporary `HOME` and no system Git configuration,
  checks the worktree's commit against `git ls-remote … refs/pull/<n>/head` and the API's head, and
  removes everything again.

## Refresh policy

A PR section refreshes when the user presses Refresh or opens it, and while it stays open at most every 60 seconds. The interval stops when the section closes or the pane unmounts, and stops after any error (including rate limiting) until the user refreshes again. There are no retries. The only background polling is opt-in: a watched pull request (`specs/pull-request-watch.md`) and GitHub-triggered automations (`specs/automation-triggers.md`), both at the visible **Check GitHub every** interval.

## Failure semantics

Results are `{ ok: true, value }` or `{ ok: false, error: { code, message, resetAt? } }` with codes `not-configured`, `gh-not-installed`, `auth`, `rate-limited`, `not-found`, `no-remote`, `not-repository`, `network`, `head-moved` (a review whose head commit is no longer the pull request's head), `failed`. Rate limits report the reset time when known. For saved-token pull-request diff reads, HTTP 429, an exhausted primary rate limit, or HTTP 403 with a valid `Retry-After` value is classified as `rate-limited`; the error response body is canceled without being read. Tokens and `Authorization` headers are never logged or included in error details; `gh` stderr is passed through a redaction of `gh[pousr]_…` and `github_pat_…` patterns before it is shown.

## Sending review comments to a task

"Send to task" adds each comment to the active composer as a code-comment attachment (file, line, diff hunk and comment) through the existing composer event, or, when no composer accepts it, puts formatted text into the workspace's new-task draft. It never submits; the user reviews and sends.

## Verification

For review threads, test both Resolve and Reopen with a foreign pull request
and with a matching number in a different repository. Each mismatch must leave
the thread unchanged and send no mutation. Exercise both actions on a matching
thread and verify a fresh ownership query before each mutation.

`packages/services/test/github.test.ts` puts a fake `gh` script on `PATH` and covers success, not installed, authentication error and rate limit, review submission (arguments with `commit_id`, refusal when the head moved, body rules), plus remote URL parsing (github.com and Enterprise) and token-path requests with an injected `fetch`. No test contacts GitHub.

`packages/services/test/githubPullRequestList.test.ts` covers `listPullRequests` with a fake `gh` (arguments, state mapping, fields) and the token path with an injected `fetch` (merged filtering). `packages/ui/test/gitPullRequestsPane.test.ts` renders the Pull requests view with a fake service: state switching, rows, links and the check-out entry.

`packages/services/test/githubPrCheckout.test.ts` uses real temporary repositories and a fake `gh`: reference parsing (number, `#n`, URL, a URL of another repository), checkout into a new worktree at the pull request's head, the draft text, no `push` in any recorded command, removal of the worktree when `gh pr checkout` fails, and the Git route used without `gh` or when `gh` is not signed in.

Real-forge run (2026-10-30, row 2171): against the private scratch repository the real service created a draft pull request, a title edited on the forge survived Push updates, `markPullRequestReady` and a close followed by `reopenPullRequest`, and the body was unchanged (`docs/parity-workstreams/receipts/p9-forge-20261030/row2171/`). The REST token arm was not run against GitHub.

## Refresh after a submitted review (row 2410)

After a review is posted from the pull request section, the section refreshes its review comments at once
(`SubmitPullRequestReviewDialog` calls `onSubmitted` only after GitHub accepts the review; the section's
`refresh()` then reads the comments again, once). A refused review refreshes nothing and shows the refusal
inside the dialog. Executed: `packages/ui/test/pullRequestReviewRefresh.row2410.test.tsx` (2: the comments
appear after a submit, and a refused submit does not refresh; the verdict panel is stubbed because it opens
its own task connection). Not run: a live GitHub review.

## Viewing a link without cloning (row 2625)

**Check out pull or merge request…** (command palette, Git pane **Check out PR…**) also has **View without
cloning**, enabled when the field holds a GitHub `https://<host>/<owner>/<repo>/pull/<n>` or `/issues/<n>` URL
(`parseGitHubItemUrl`; a trailing `/files`, query or fragment is ignored). It works for any repository, not
only the project's remote, and never clones, fetches or creates a worktree.

- **Host.** `IGitService.viewGitHubItem({ url })` → `GitHubService.viewRemoteItem`: REST reads of the item
  (`/pulls/<n>` or `/issues/<n>`), its issue comments and, for a pull request, its review comments (up to 50
  per list, 100 shown, oldest first; "Only the first comments are shown." when cut) and the diff
  (`application/vnd.github.v3.diff`, 2 MB cap). A token saved in the Git pane for that host is sent to that host
  only; without one the requests are unauthenticated (public repositories). A private repository answers "not
  found" with a hint to save a token. Nothing is written.
- **Window.** The dialog shows title, state, author, labels' item text, head → base, description, comments (review
  comments name file and line) and the diff, with "Nothing was cloned." A pull request adds "Choose Check out to
  open this pull request in its own worktree": checkout stays the separate **Check out** button (the existing
  flow, project's own repository only) and is never started by viewing.
- Verified by `packages/services/test/githubRemoteItem.row2625.test.ts` (injected fetch: parsing, pull request
  with discussion and diff and no Authorization header, issue without diff, bad URL, missing item) and
  `tests/fixtures/github-link-view-real-app.row2625.mjs` (real app, local fake GitHub API).

## Revert a merged pull request (row 3044)

A merged pull request's follow-up bar offers **Revert pull request…**. It asks first ("Revert pull request #N? Opens a new pull request on GitHub that reverts #N “title”. Nothing is merged…"). Confirming calls `IGitService.revertPullRequest`, which reads the pull request (it must be merged) and sends GitHub's `revertPullRequest` GraphQL mutation once, through the same transports as the rest of this adapter (`gh api graphql`, else the saved token). The result is the new pull request's number and URL (shown in a toast). A forge error is shown as GitHub gave it (redacted of secrets) and is not retried; a pull request that is not merged is refused before any mutation. GitHub only: other forges have no revert here.

Executed: `pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/githubRevertAndCredits.rows3044-3050.test.ts` (merged revert with exactly one mutation; open pull request refused; a forge error shown once without retry).

## Remove agent credits when merging (row 3050)

Setting **Remove agent credits when merging** (`gitWorkflow.removeAgentCreditsOnMerge`, Settings → Git, off by default) and the merge dialogs' **Remove agent credits from the commit message** checkbox (remembered per project in browser storage, which overrides the setting) make a GitHub merge or squash send an explicit commit message with recognized agent credits removed.

- **What counts.** `Co-authored-by:` trailers whose name is a known agent (Claude, Codex, ChatGPT, Copilot, Cursor, Gemini, Aider, Devin, Windsurf, Cline, Orvlet, OpenCode, Amazon Q, Jules, Junie) or whose mailbox is a known agent address, and generated-by lines such as `🤖 Generated with [Claude Code](…)` (`stripAgentCredits`, `@orvlet/shared`). A human co-author is never removed, and a name that is not a recognized agent is kept.
- **The message.** Orvlet composes the message GitHub would use (squash: `<title> (#N)` with the commits' messages; merge: `Merge pull request #N from owner/branch` with the title) and removes the credit lines (`composeMergeCommitMessage`, `messageWithoutAgentCredits`). It is sent as `--subject`/`--body` (gh) or `commit_title`/`commit_message` (REST). When nothing is removed, GitHub's own message is used unchanged.
- **Before merging** the dialog calls `previewMergeMessage` and lists the exact lines that will be removed.
- **Not applied** to a rebase merge (no merge message), to a repository with a merge queue on the base branch (it writes its own message), or to a branch stack merged natively. The pull request's own commits are never rewritten.

Executed: `pnpm exec tsx --test packages/shared/test/mergeAgentCredits.row3050.test.ts`; `pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/githubRevertAndCredits.rows3044-3050.test.ts` (a squash removes only agent lines and keeps the human co-author; off, rebase and a merge queue add no message).


### Auth identity during an operation

A public GitHub operation admits one immutable method, account and selected credential per host.
Nested steps reuse that operation scope. Subsequent CLI, REST and transport-fallback admission
revalidates the current selection and refuses a change instead of switching identity. A caller
may explicitly retry as a new operation under the new selection; no write is retargeted silently.
The snapshot is private and ephemeral, never persisted or returned to the renderer.

## PR failed Actions logs, rerun, conversation comments and auto-merge

- **Failed workflow logs and rerun in PR checks**: when a failing check links to a GitHub Actions
  workflow run (`/actions/runs/<runId>`), the PR checks list offers **View failed log**
  (`getFailedWorkflowRunLog`) in an inline/dialog viewer (reporting unavailable/CLI-missing errors
  explicitly without fabrication) and **Rerun failed jobs** (`rerunWorkflowRun` with
  `failedOnly: true`) strictly behind a confirmation dialog naming the workflow/check and run id.
- **Top-level Conversation comments**: `PullRequestEngagementPanel` renders a **Conversation**
  section that loads top-level PR/issue comments via `getPullRequestConversationComments` (`github.getConversationComments`) on explicit open/reload
  (showing author, timestamp, link and body) and a composer that posts once via `commentOnPullRequest`.
- **Enable GitHub auto-merge**: `MergePullRequestDialog` offers a confirmed **Enable auto-merge**
  action calling `enablePullRequestAutoMerge` pinned to the displayed `headSha` and chosen merge
  method, displaying both in the confirmation before sending.

MCP requests with both `auto: true` and `stack: true` use GitHub's native
`enablePullRequestAutoMerge` mutation with `includeStack: true`. The existing
approval and confirmed head checks apply before dispatch. An unsupported schema
returns an error without scheduling a single-PR merge. Single-PR GraphQL
documents omit the stack field so Enterprise Server can validate them.
