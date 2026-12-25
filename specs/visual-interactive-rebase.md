# Visual interactive rebase and hunk picking

Git Graph has a **Rebase** view that plans and runs a real `git rebase -i` on the workspace's
current branch, and a **Pick hunks** action that copies selected hunks of any commit into one new
commit on the current branch. Both are Host operations of `IGitService` (the Host that owns the
workspace); the renderer only edits a plan and shows results.

## Planning

- **Entry.** Selecting a commit in the graph offers **Rebase onto this commit…** (interactive rebase
  of the commits after it) and **Pick hunks…**. The Rebase view can also be opened from the view
  bar; it then starts from the selected commit, or asks the user to select one in the graph.
- `planInteractiveRebase({ workspacePath, baseCommit })` reads `git rev-list --reverse
  <base>..HEAD` (at most 100 commits) and returns a plan: the full base and HEAD ids, the current
  branch, and one todo per commit (full id, short id, author, subject, action `pick`). It refuses:
  a detached HEAD, a base that is not an ancestor of HEAD, an empty range, a range with more than
  100 commits, and a range containing merge commits ("This range contains merge commits. Rebasing it
  here would flatten them; choose a later base commit.").
- The plan editor shows the commits oldest first. Each row has an action (Pick, Reword, Edit,
  Squash, Fixup, Drop), a message field for Reword (and optionally Squash), **Move up** / **Move
  down** buttons and drag-and-drop reordering. A preview counts kept, squashed, dropped and edited
  commits. Validation (`validateRebasePlan` in `packages/shared/src/visualInteractiveRebase.ts`) is
  shown before start: the first kept commit cannot be squash/fixup, not every commit can be dropped,
  and a reword needs a non-empty message.

## Running

`startInteractiveRebase({ workspacePath, plan, confirmed: true })`:

1. Refuses without `confirmed: true`. The UI asks first: "Rewrite N commits on <branch>? Orvlet
   saves the current tip as <backup ref> first. Nothing is pushed."
2. Re-reads the repository: the branch and HEAD must equal the plan's (`stale` otherwise), the
   working tree and index must be clean, no merge, rebase, cherry-pick, revert or bisect may be in
   progress, and the plan's todo ids must be exactly the commits of `<base>..HEAD` (each once). The
   Host never uses text from the renderer in the todo: it writes `pick <full id>` lines itself.
3. Creates the backup ref `refs/orvlet/backups/rebase-<UTC time>` at HEAD (create-only).
4. Writes the todo to a file in the Git directory and runs `git rebase -i <base>` with
   `GIT_SEQUENCE_EDITOR` set to a command that copies that file over Git's todo, `GIT_EDITOR=true`
   (a squash keeps Git's combined message without its comment lines), hooks disabled
   (`core.hooksPath` = the null device) and no terminal prompt. Actions map to todo lines: pick →
   `pick`, drop → `drop`, fixup → `fixup`, squash → `squash`, edit → `edit`; reword (and a squash with
   a message) → `pick`/`squash` followed by `exec git commit --amend --no-verify --allow-empty
   -F <message file>` whose message file the Host wrote in the Git directory.
5. Records the backup ref name in `rebase-merge/orvlet-backup-ref` so a paused rebase still knows
   it, then returns the rebase state.

`getInteractiveRebaseState({ workspacePath })` reads `rebase-merge/` (or `rebase-apply/`): in
progress or not, the branch being rebased, onto, the original head, done and remaining step counts,
the stopped commit, the conflicted paths (`git diff --name-only --diff-filter=U`) and the backup
ref. The status is `idle`, `completed` (returned by an operation that finished), `conflicts`,
`stopped` (an `edit` stop or a failed `exec`) or `in-progress`.

**Continue**, **Skip commit** and **Abort** call `controlGitOperation({ workspacePath, operation:
"rebase", action, confirmed: true })` (shared with cherry-pick, `specs/git-conflict-preview.md`),
which runs `git rebase --continue` (with `GIT_EDITOR=true`), `--skip` or `--abort` and returns the
new state. Continue refuses while conflicted paths remain ("Resolve and mark every conflicted file
first."). Abort and skip are confirmed in the UI. Conflicts are resolved with the Git
pane's conflict view (`specs/merge-conflicts.md`), which already understands a rebase; the Rebase
view links to it and lists the conflicted files.

## Hunk picking

- `getCommitHunks({ workspacePath, commitId })` returns the commit's patch against its first parent
  (`git show --format= --no-color --no-ext-diff -U3`), parsed with the shared diff parser into files
  and hunks with fingerprints. The Host captures standard output in a private file, rejects patches
  larger than 4 MiB before reading them into memory, and decodes each file separately. Merge commits
  and root commits are refused. Binary files and files whose changes are not UTF-8 text are listed
  without hunks.
- `pickCommitHunks({ workspacePath, commitId, hunks, message, confirmed: true })` requires an empty
  index (nothing staged) and no operation in progress. The Host recomputes the patch of that commit,
  keeps only the selected hunks (matched by file, coordinates and fingerprint; a mismatch is
  `stale`), builds the patch with the review pane's hunk patch builder, runs `git apply --check
  --index` and then `git apply --index`, and commits with the given message (`--no-verify`). When the
  hunks do not apply to the current checkout nothing is changed ("The selected hunks do not apply
  cleanly to the current branch."). The result names the new commit.

## Invariants

- Nothing is pushed or fetched. No command runs through a shell except the sequence editor and the
  `exec` lines the Host writes, whose paths it quotes itself.
- Every rewrite leaves a backup ref; the undo journal (`specs/git-undo-journal.md`) lists backup
  refs and restores them.
- Requests and results are validated with zod schemas in `packages/shared/src/visualInteractiveRebase.ts`.

## Verification

`packages/services/test/gitInteractiveRebase.test.ts` runs against real temporary repositories:
reorder + squash + drop + reword produce the expected history; a stale plan and a dirty tree are
refused; a plan whose ids are not the range is refused; a conflicting reorder stops with
`conflicts`, is resolved and continued; a second conflict is aborted and HEAD returns to the
original tip; `edit` stops and continues; the backup ref exists; hunk picking creates a commit with
only the selected hunk and refuses stale fingerprints and a dirty index.
`packages/ui/test/gitRebaseView.test.ts` renders the plan editor with a fake service and checks
reorder, validation, confirmation and the conflict state.
