# Git branch stacks

Git Graph has a **Branch stacks** view for explicit parent relationships between local branches and
for restacking their descendants after a parent moves. The workspace-owning Host owns stack metadata
and coordinates Git; Git refs and each worktree's rebase directory remain authoritative for branch and
in-progress operation state.

## Stack graph

- Every local branch is listed. A branch may have no parent, or one explicit local parent. The graph
  is acyclic. Assigning a parent records the merge base that separates the child's commits from that
  parent. A parent must be a distinct local branch in the same repository, and the two histories must
  have a merge base. Removing a parent only removes metadata; it never removes or moves a branch.
- Parent links are stored in a Host-owned private file under the Orvlet data root. The file is keyed
  by `workspaceIdentity?.trim() || workspacePath` and the resolved common Git directory identity;
  the file contains hashes instead of raw workspace paths or remote identities. It does not persist
  worktree paths; recovery rediscovers a permanent worktree by branch and derives temporary
  operation paths from the journal ID. Two remote workspaces with equal filesystem paths do not
  share records. The active restack journal is stored with the graph and is written atomically under
  a file lock.
- **Parent moved.** The saved base is the parent head the child was last based on (the merge base
  when the parent was assigned, the replay target after a restack). When the parent's current head
  differs from that base, the view marks the child "Parent moved. Restack to update." This is a
  read-only comparison of values the Host already returns; it changes no ref or link.
- A missing parent ref, missing saved base commit, invalid graph or corrupt store is shown as an error
  and is never silently repaired or discarded. The user may remove or replace a stale parent link.

## Preview and admission

**Restack dependents** starts at a chosen parent and visits its descendants in topological order.
The preview shows every affected branch, its pinned current head, saved old base, target parent, and
the commits Git will replay. It pins the root head and all affected branch heads. The preview is stale
if any ref, repository identity, graph edge or affected worktree state changes before confirmation.

The Host rechecks the complete preview on confirmed start. It refuses a detached or missing branch,
a cycle, an invalid ancestry range, merge commits in a replay range, an active merge/rebase/cherry-pick/
revert/bisect, an ambiguous worktree, or a dirty affected worktree. Branches without an existing
worktree use an Orvlet-owned operation worktree outside the checkout, at
`<data root>/worktrees/.branch-stack-operations/<scope hash>-<operation id>-<branch hash>`. It lives in
the `worktrees` storage subfolder because the desktop's own Git runs under the private-state guard
(`specs/command-sandbox.md`), which refuses checkouts elsewhere in the storage root; the earlier
`git-branch-stacks/v1/operations/` location failed there before Git could create the checkout, so no
usable operation worktree exists at it. The folder has no worktree metadata, so worktree cleanup never
lists it as an orphan; Git hooks are disabled for the
operation and no branch is deleted. All Git commands use the hardened Git provider on the owning
Host. Nothing fetches or pushes.

## Running, recovery and failure

The Host saves a create-only `refs/orvlet/backups/stack-<operation>/<branch-hash>` ref for every
affected branch before the first rewrite, then persists the operation and advances one child at a
time. Each child with commits after its saved base is rebased onto its parent's current head. A child
with no commits after its saved base moves to the parent's current head after the same clean-tree and
recovery-ref checks. It uses `git checkout --no-overwrite-ignore -B` to move the branch and worktree
together; if an ignored or untracked file collides with a path in the parent tree, Git refuses the
checkout and preserves that file, the branch ref, and the worktree. Children with commits replay in a
detached Orvlet operation worktree; the existing branch worktree is updated only after replay succeeds,
using the same no-overwrite checkout. A collision leaves the original branch and worktree in place and
keeps the replay worktree plus recovery refs for inspection. Aborting uses Git's rebase-quit behavior
and removes an operation worktree only if it has no tracked, untracked, or ignored local files. The
Host never stashes or deletes ignored data. The Host rechecks the chosen parent head after each Git
operation before saving the new base or starting the next child. A parent that moves during a rewrite stops the run in a
recovery-required state with its backup refs kept. Any other ref mismatch stops the run before that
branch is changed; previous completed steps and all recovery refs remain.

Completion carries the exact parent head used for replay or checkout and the exact resulting child
head through publication into the journal writer. Before advancing the step, the Host rechecks both
refs against those values. It never adopts a newly observed parent as the saved base or a newly
observed child as a completed rewrite. A mismatch after publication persists recovery-required at
the current step, retaining the old parent link, backup refs and operation worktree; later descendants
remain untouched. This applies to zero-commit children and conflict Continue as well as initial
replay. Git refs remain authoritative: ref checks and the private journal are separate operations,
not an atomic transaction with external Git writers. The journal records applied pinned commits,
never a claim that later external ref movement is impossible.

A conflict pauses at the affected worktree and records its branch, path, expected heads and progress.
The user resolves files through the existing Git conflict UI, then chooses **Continue** or confirms
**Abort**. The native Git rebase state plus the Host journal allow the operation to be read after a
Host restart. A journal/ref mismatch becomes an explicit recovery-required state; Orvlet does not
guess whether a partially completed external Git command succeeded. Continue and abort never delete
branches or backups. An Orvlet-created temporary worktree is removed only after it is clean; if
removal is unsafe it is left for the user to inspect.

## Pull requests

**Open stack pull requests** starts at a chosen root and opens one pull request per branch below it,
in the same breadth-first order as a restack, with `base = parent`. The title is the branch's top
commit subject and the body names the stack and its parent. Branches must already be pushed: Orvlet
never pushes here and refuses a branch whose remote-tracking ref is missing or behind its local head.
Draft is the default and is the user's choice in the confirmation dialog.

For each branch the Host first lists the open pull requests whose head is that branch. None opens a
new one; one already on the stack's parent is left unchanged and reported as such; one on a different
base is moved with `gh pr edit --base` (or the REST `PATCH`) and reported as updated. Running the
action again after a restack is therefore safe and only changes a base that no longer follows the
stack. A failure stops at the first branch and reports the forge's message; pull requests already
opened stay, and retrying is safe because the action is idempotent per branch. The action is refused
while a restack journal is active. `gh` and a saved token are both supported; the compare page
fallback of the single pull request dialog does not apply to a chain.

## Verification

Service tests use isolated temporary Git repositories and a temporary Host data root. Ref-movement
fixtures execute the production Git provider and move real refs between publication validation and
journal completion; they verify parent/child mismatch, zero-commit children, conflict Continue,
unchanged graph links, untouched later descendants, retained backups and reopened recovery. They cover
persist/reopen, workspace-identity isolation, cycles, parent assignment, topological previews,
stale-head and dirty-worktree refusal, create-only recovery refs, ignored-file collision preservation
for both no-commit movement and committed-child publication, actual Git conflict/continue/abort with
an existing child worktree, and reading a paused operation after recreating the service. A rendered Git Graph test exercises the
reachable stack view and confirmation flow against the real service. A separate real Electron run is
needed before claiming visible-app acceptance. The stack pull request action is proven by
`tests/fixtures/branch-stack-prs-real-app.row2564.mjs`: a real Electron run with a stateful fake `gh`
and a disposable local bare remote as `origin`'s push URL, so push/tracking-ref checks and the
`base = parent` chain are real Git and fake forge calls only.
