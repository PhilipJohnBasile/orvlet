# Non-Git folders as projects (row 2054)

## Goal

A folder that is not a Git repository opens as a project with chat, files and terminal. The Git pane
says which Git features are unavailable (changes, commits, branches, worktrees, pull requests) and offers
**Initialize repository**.

## Behavior

- `IGitService.initializeRepository({ workspacePath, workspaceIdentity? })` runs on the Host that owns the
  folder (`packages/services/src/git/gitInitializeRepository.ts`). The folder is classified `repo`
  (already inside a repository), `initable`, `missing` (absent or not absolute) or `notDirectory`. Only
  `initable` is initialized; any other class returns `initialized: false` with a plain message and
  changes nothing, so a sub-folder of a repository is never re-initialized.
- Initialization is `git init --quiet` followed by `git commit --allow-empty -m "Initial commit"`, with
  argument arrays and no shell. The commit is empty on purpose: nothing from the folder is staged or
  committed, so no private file is captured. When the commit fails (for example no `user.name`), the
  repository is kept and the message says the commit failed and why.
- The Git pane empty state for a non-repository (Git installed) shows the explanation and the
  **Initialize repository** button; on success the pane refreshes.
- Opening a non-Git folder itself already works; this row adds the explanation and the action.

## Verification

`packages/services/test/gitInitializeRepository.test.ts` (real temporary directories): classification of
all four classes, initialization, empty commit, untouched untracked file, no re-initialization of a
repository or a sub-folder.
