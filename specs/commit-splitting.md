# Splitting changes into commits

## Goal

Turn a working tree with several unrelated changes into a short sequence of atomic,
dependency-ordered commits with Conventional Commit messages, like `omp commit`, while the user
keeps control: the model proposes, the user edits and confirms, the Host builds and (optionally)
checks every commit, and the branch moves only when all of it succeeded.

## Where

Git Graph → **Split changes** (`packages/ui/src/git-graph/GitCommitSplitPane.tsx`). The Host that
owns the workspace runs everything through `IGitService` (`packages/services/src/git/commitSplitService.ts`);
the renderer never runs Git.

## Planning

`planCommitSplit({ workspacePath, workspaceIdentity? })`:

- Refuses when a merge, rebase, cherry-pick, revert or bisect is in progress, when HEAD is detached,
  when anything is staged ("Unstage your changes first; the split decides what goes into each
  commit"), when a file is conflicted, when nothing changed, or when more than 200 files changed.
- Reads the changed files relative to HEAD (`git status --porcelain=v1 -z --untracked-files=all
  --no-renames`): modified, added (untracked, not ignored) and deleted, sorted by path.
- Asks the Host's current model (the commit message generator's model, `querySource:
  git_commit_split`) with the files and bounded diffs (2,000 characters per file, 16,000 in total;
  a new file's first 2,000 characters), marked as data, for JSON
  `{"commits":[{"message","files"}]}`: at most 20 commits, dependencies first, every file exactly once.
- Validates the answer: JSON, every commit subject a Conventional Commit (`type(scope)!: subject`),
  every changed file in exactly one commit and no unknown file. Anything else fails with the reason
  and nothing is shown as a plan.
- Returns the plan with the branch, HEAD, the files and a fingerprint: SHA-256 of HEAD and the tree
  Git writes from a temporary index holding every changed and untracked (not ignored) file, exact to
  the byte.

## Editing

The view shows each proposed commit with its message (editable), its files (each with a chooser to
move it to another commit) and up/down buttons to reorder commits. A commit left without files is
dropped. **Create N commits** is enabled only when every file is in one commit and every message is
non-empty; a subject that is not a Conventional Commit is marked but allowed (the user wrote it).
An optional **Check each commit with** command (one line, at most 500 characters) can be given.

## Applying

`applyCommitSplit({ workspacePath, headCommitId, fingerprint, commits, verifyCommand?, confirmed: true })`,
after the confirmation dialog:

1. Refuses when HEAD moved or the fingerprint changed ("Plan it again"), or when the commits do not
   cover the changed files exactly.
2. Builds every commit object in a temporary index in the Git directory (`read-tree HEAD`, `add -A`
   of the commit's files, `write-tree`, `commit-tree` with the previous commit as parent). The
   user's index, files and branch are untouched. The final commit holds every changed file; it is
   saved as `refs/orvlet/backups/split-<UTC time>` so the files can always be recovered.
3. With a check command: for each commit in order, the Host creates a temporary detached worktree
   of that commit outside the project (`git worktree add --detach`, hooks disabled), runs the
   command there (in the project's subfolder when the project is inside the repository) with the
   user's shell **inside the command sandbox** (the project's sandboxed mode, Workspace write for
   the temporary checkout, network only when that mode allows it; 10-minute limit, the last 4,000
   characters of output kept), then removes the worktree. The user's folder, index and untracked
   files are never touched, so edits made meanwhile are kept. The checkout holds only the commit's
   files: ignored folders such as `node_modules` or `.env` are not there, so the command must work
   in a fresh checkout. The environment and processes left behind are handled as for watcher
  scripts (`specs/automation-triggers.md`, "Watcher scripts"). The first failing check (or a sandbox that cannot be enforced) stops
   everything: the result is `verification-failed` with the commit and the output, and the branch
   does not move.
4. Moves the branch with `update-ref <branch> <final> <HEAD>` (fails if the branch moved). Index
   entries of split files the user did not stage meanwhile move to the new commit
   (`git reset -- <files>`); a split file the user staged while the checks ran keeps what they
   staged, and nothing outside the split is touched.

Nothing is pushed. Hooks do not run: commit objects are written directly and every Git command of
the split runs with `core.hooksPath` set to the null device.

## Verification

- `packages/services/test/gitCommitSplit.test.ts`: a real repository with a mixed tree (a type, a
  file using it, a doc change, a deletion) and a scripted model answer through the Host's commit
  message generator: three commits in order with the check passing after each; a wrong order whose
  first check fails leaves HEAD, status and files unchanged; checks run in a separate checkout under a
real Seatbelt sandbox while an edit made meanwhile and untracked files in the project survive; stale fingerprint and incomplete plans
  refused; non-Conventional, incomplete and non-JSON answers, staged changes and a missing model
  refused.
- `packages/ui/test/gitGraphPanesRendered.test.ts`: the mounted Split changes view with the real Git
  service proposes, moves a file between commits and creates the commits.
