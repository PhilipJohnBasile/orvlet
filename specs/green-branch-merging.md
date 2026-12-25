# Automatic green-branch merging for agent teams

Maintainer tooling (not shipped). Agent teams work on one branch per agent. A merge cycle integrates only
branches whose changed source files pass lint, then runs the repository's full gates on the combined result.
A branch that is red, conflicts or carries a blob larger than 20 MB is never merged; its agent gets a note in
the team inbox, and the base branch is left exactly where it was.

## Behavior

- `pnpm merge:green --repo <checkout> --base <branch> [--prefix <branch-prefix>] --inbox <dir>`
  lists local branches under the prefix (default: every local branch except the base) with commits ahead of the
  base, oldest name first.
- The checkout must be clean before the cycle starts. The script never fetches, pushes, deletes a branch, or
  touches a branch it does not merge.
- A branch with no commits ahead is skipped without a note.
- A branch carrying a blob over 20 MB is skipped with a note. Model weights and caches never enter the base
  branch through this script.
- Each candidate is merged with `--no-ff`. Changed source files (`.ts`, `.tsx`, `.mjs`, `.js`, outside `docs/`)
  are linted after the merge. A lint failure resets the base to the pre-merge commit, so the merge is not
  retained, and writes a lint note with the first reported errors.
- A merge conflict is aborted and writes a conflict note.
- After every lint-clean merge, the configured gates run in order on the combined tree. The default gates are
  `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check` and `pnpm check:english`. If any gate fails, the base
  is reset to the commit it had before the cycle and every merged branch gets a gate note naming the failed
  gate and the captured log. The base branch therefore stays green.
- A cycle that merges nothing is not a failure: it prints the notes it wrote and exits 0. A gate failure exits 1
  so a caller can stop a larger pipeline.
- Notes are Markdown files named `RED-<branch>.md` in the inbox; each note names the branch, the cause, the
  command, and what the agent should do. An existing note for the same branch is appended, never overwritten.
- `--lint-command`, `--gate` and `--log-dir` exist for tests and for repositories with a different toolchain.
  The changed-file lint command receives the files as arguments. Each gate is a shell command run in the repo.
- `--dry-run` lists what would be attempted and changes no ref.

## Safety

- Only a clean checkout is accepted, so `git reset --hard` cannot discard a worker's uncommitted files.
- The reset target is the exact commit recorded before the cycle; the script never resets to a moving ref.
- The script is local-only: no network calls, no telemetry, no upload.

## Acceptance

- A green branch merges and its files reach the base.
- A branch whose changed files fail lint is not merged and gets a lint note.
- A conflicting branch is not merged, the merge is aborted, and it gets a conflict note.
- When a full gate fails, every merge from that cycle is rolled back, the base stays at the pre-cycle commit,
  and each merged branch gets a gate note.
- A branch with a large blob is skipped, and no blob enters the base.
- The script prints a deterministic summary line for automation.

## Executed

- `node --test tests/merge-green-branches.test.mjs` — 5 scenarios (green, lint-red, conflict, gate-red,
  large-blob) in temporary Git repositories.
- A manual cycle against this worktree's own branches is recorded in the receipt.

## Not run

- A real multi-agent production cycle on a remote; the script has no network behavior by design.
