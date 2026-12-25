# Pull request status menu in the session header (row 2559)

A **PR** button in the session header (shown for a local, non-temporary session in a Git repository on a branch) opens a menu for that branch's pull request. It reads GitHub once per open through `useGitHubPullRequest` (`poll: false`), never on an interval, so it adds no background network use.

- **With a pull request:** the title (`#7 Title`), one merge-status line (Merged, Closed, Draft, Has conflicts, Checks failing, Checks running, Ready to merge, Checking mergeability) and the checks with failing ones first, then pending, cancelled, skipped and passing (`pullRequestMenuModel.ts`). Actions: **Open** (the pull request in the browser) and **Copy link**.
- **Without one:** "No pull request for this branch yet." and **Create pull request…**, which opens the same create dialog as the Git pane.
- When GitHub cannot be read (no remote, no GitHub CLI or token) the menu shows that message instead; nothing is retried.

Verification: `packages/ui/test/pullRequestMenuModel.row2559.test.ts` (ordering and status line). Not run: the menu in a real app against a GitHub pull request, which needs a real github.com remote and credentials.
