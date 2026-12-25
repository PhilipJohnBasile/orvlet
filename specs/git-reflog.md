# Reflog browsing and recovery

## Behavior and ownership

Git Graph has a **Reflog** view. It reads the latest 200 available entries across
the repository's local reflogs, including HEAD, and shows the full commit id,
reference/date selector and Git's reflog message. Refresh is explicit. The list
is bounded and says when older entries were omitted. An empty or failed read is
distinct from a complete history.

The workspace's Host owns all Git reads and writes through `IGitService` and the
existing asynchronous argument-array Git command provider. The renderer keeps
only a transient list, selection, branch-name draft and request state. Main has
no repository state. The workspace-scoped service provider routes remote
workspaces to their own Host; "local reflog" means local to that Host, never a
fetch from an upstream. Requests and stale-result guards bind both the service
instance and workspace path, so equal paths on different Hosts stay distinct.

Reflogs expire, can be disabled, and are not synchronized by fetch or push.
Deleting a branch may remove its reflog; HEAD or another surviving reflog may
still contain its former commit. Already pruned objects cannot be recovered.
The view states these limits and does not promise complete historical recovery.

## Recovery contract

Selecting an entry exposes **Create recovery branch** with a required explicit
new branch name and the selected full commit id. The confirmation says the
current checkout and uncommitted files remain in place. No automatic branch
name, overwrite, checkout, reset, stash, clean, commit, fetch or push occurs.

`getReflog({ workspacePath })` returns a runtime-validated bounded snapshot:
repository root, worktree Git directory, opaque directory identity, entries and `truncated`. These paths
identify the read; they are not execution destinations supplied by the UI.
`recoverReflogCommit({ workspacePath, repoRoot, gitDirectory, repositoryId, commitId,
branchName })` re-resolves the workspace and rejects a changed repository before
any write. It validates a literal full SHA-1/SHA-256 id, verifies that the object
is still a commit, validates a literal branch name with Git, then creates
`refs/heads/<branchName>` atomically with an expected nonexistent old id. The
selected id, rather than a mutable reflog index, is the recovery target. An
expired entry remains recoverable if its commit object still exists.

The opaque identity hashes the canonical Git directory plus its filesystem
device, inode and creation time from asynchronous reads. Replacing `.git` at
the same path invalidates the snapshot; no identity cache or token registry is
kept. It is rechecked immediately before branch creation. This detects ordinary
directory replacement, not adversarial filesystem changes during Git's own
atomic ref operation.

The atomic update never follows an existing symbolic ref and fails if any
branch/ref with that name already exists, including a concurrent creator. A
failed/ambiguous mutation is not retried. On success, the Host invalidates its
Git projection and reports the created branch and exact id. The UI reports
success without navigating away. Repeating a successful request fails safely
as an existing branch; there is no second accepted command queue.

Every request is validated before Git runs. Output is bounded to 1 MiB for the
list and small fixed limits for metadata; reflog commands have a 10-second
deadline (existing repository resolution retains its 15-second bound). Reference
transaction hooks are disabled for these commands so recovery cannot execute
repository hook code. Replace refs, signature verification and notes are not
applied to the reflog projection. No shell, external diff, pager, lazy object fetch, credential request
or network retry is allowed. Reflog messages are rendered as text and bounded;
control characters are removed from presentation. Logs do not contain reflog
messages or branch drafts. Errors explain unavailable repositories, stale
repository identity, invalid names, missing objects, collisions or Git failure.
Git must support the explicit `--no-lazy-fetch` option. An older binary fails
before reading or creating refs instead of silently allowing promisor fetches.

## Asynchronous UI behavior

Changing workspace/Host or closing the view invalidates pending list and
mutation presentation. A late result cannot populate or announce success in a
replacement workspace. Double submission is synchronously gated while a
recovery request is pending. Switching between Graph and Reflog resets the
transient reflog selection; there is no persisted recovery draft or migration.
Closing the view does not cancel or roll back an already admitted Git write.

## Verification plan

- Temporary real Git repositories: make a commit unreachable from branches,
  select it through reflog, recover it into an explicit branch, and compare HEAD,
  index, staged/unstaged diffs and untracked bytes before/after.
- Existing names, symbolic refs, invalid/option-like names, malformed requests,
  missing commit, changed repository identity, SHA formats, empty reflogs,
  output limits and command failures; concurrent create must not overwrite.
- Renderer hook: stale list and recovery results across Host instances with the
  same path, unmount, and duplicate-submit admission.
- Actual source Electron controls through the real Host and a disposable Git
  repository: Git Graph → Reflog → select lost commit → create recovery branch;
  read back the new ref and prove the dirty checkout remains unchanged. No
  synthetic Git service qualifies this joined acceptance.

These are planned gates until the corresponding receipts are recorded. They do
not qualify a signed/package release or a live remote Host.

## Git hardening

Orvlet's own Git here is hardened as described in `specs/git-hardening.md`. Reflog reads run at `read` with `--no-show-signature`; recovering a commit onto a branch is `user-action`.
