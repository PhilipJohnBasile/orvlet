# GitLab merge requests in tasks

## Scope

GitLab merge requests use the user's installed `glab` CLI and its existing local authentication. Orvlet does not create, update, approve, merge, or comment on a merge request in this task flow. It does not add a GitLab token store or fabricate login state.

## Detect a merge request for a task branch

The owning local Host reads the repository root and current branch, then runs `glab mr list --all --source-branch <branch> --output json` for that repository. The task row has an explicit **Check GitLab MR** action; rendering a row does not call `glab`. Until the workspace has been checked, the action is shown only with the row's hover/focus actions (rows stay quiet when nothing is known yet); hovering or focusing a row hides its metadata line and mounts the action there, so it stays reachable by mouse and keyboard. Once checked, the result (link, "no merge request" or an error) also stays in the row's metadata line, and every row of that workspace shows the same result. Using it never opens the task (the click does not reach the row). After the user checks, the newest matching merge request is shown as a link with its state. A detached or unavailable branch has no merge request. Results are validated against the exact source branch before they are shown. Repeated row requests for the same workspace may reuse a bounded, short-lived in-memory result. Nothing polls in the background.

The command runs with prompting, update checks, color, and pagers disabled. It uses the user's existing `glab` configuration and environment for authentication. A missing CLI, sign-in failure, rate limit, network failure, or non-repository result is reported as a useful error and is never presented as “no merge request.”

## Start a task from a merge request URL

The user can paste a GitLab merge request URL for the local repository. **View without cloning** in the
check-out dialog also accepts pasted GitLab merge request URLs (`/<group>/<project>/-/merge_requests/<iid>`),
reading the merge request via `viewGitLabMergeRequestByUrl` and rendering its IID, title, state, draft
status, author, source/target branches, head SHA and description without cloning or creating a worktree.
Otherwise, **Check out** validates its host, project path, and IID, reads the merge request with `glab mr view <iid> --output json`, creates a managed worktree from the current local HEAD and checks out the merge request head into that worktree with `glab mr checkout <iid> --branch <managed-branch>`. This runs only in the newly created worktree. The Host checks for active turns in the destination before detaching, deleting the temporary base branch, and starting the CLI. A refusal leaves the checkout as it stands. Other failures remove the new worktree and branch only after another check confirms the destination is idle.

Immediately before creating the managed worktree, Orvlet resolves the local repository's GitLab remote again and verifies that its host and project still match the pasted and reviewed URL. If the remote changed after preview, checkout is refused before worktree creation; an IID is never resolved against a different project.

The new task opens in the created worktree with a draft containing the title, URL, source and target branches, author, and description. The draft is marked as information, not instructions; opening the task does not send it. The flow never pushes or writes to GitLab.

Only local workspaces are supported. Remote workspace identities are not treated as local paths, and a merge request URL for another project is rejected. The user may need to trust the repository before `glab` can run Git there; trust and command approval remain Host-owned.

## Verification boundary

Service tests use a fake `glab` executable and local Git repositories. They cover branch detection, URL validation, task worktree checkout, rollback, and command arguments without contacting GitLab. These tests do not establish live GitLab authentication, network/API compatibility, or checkout acceptance against a real GitLab instance; those remain separate acceptance gates.
