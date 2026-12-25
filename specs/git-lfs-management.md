# Git LFS: tracking, transfer and locks

Git Graph has an **LFS** view. Every operation is an `IGitService` Host route implemented by
`packages/services/src/git/gitLfsService.ts` with the real `git lfs` command; there is no Orvlet
copy of tracking, file or lock state.

## Capability

`getLfsOverview({ workspacePath })` returns whether `git lfs version` runs (and its version). When
Git LFS is not installed the view says "Git LFS is not installed on this Host." and offers nothing
else. Otherwise it returns:

- **Tracked patterns** from `git lfs track` (the `.gitattributes` entries with `filter=lfs`), each
  with the file it comes from.
- **Files** from `git lfs ls-files --long --size --json`: path, object id, size in bytes as Git LFS
  reports it, and whether the content is present locally (`materialized`) or only the pointer
  (`pointer`).
- **Locks** are read separately (below) because they need the LFS server.

## Actions

| Action | Command | Notes |
| --- | --- | --- |
| Track | `git lfs track -- <pattern>` | writes `.gitattributes`; the user commits it |
| Untrack | `git lfs untrack -- <pattern>` | only a pattern currently tracked |
| Pull | `git lfs pull [--include=<paths>]` | downloads content for all files or the selected ones; `--include` separates paths with commas, so a selected path containing a comma is refused (Pull all LFS content downloads it) |
| Push | `git lfs push -- <remote> <branch>` | uploads the current branch's LFS objects to the chosen remote; requires `confirmed: true`; the remote is a name (letters, digits, `.`, `_`, `-`, never starting with `-`) |
| Locks | `git lfs locks --json` | list: id, path, owner, locked-at time |
| Lock | `git lfs lock --json -- <path>` | returns the lock the server created |
| Unlock | `git lfs unlock --json [--force] --id=<id>` | `--force` only with the user's explicit choice (someone else's lock) |

- Patterns are at most 200 characters, relative, without `..`, and passed as one argument.
- Hooks are disabled, no terminal prompt (`GIT_TERMINAL_PROMPT=0`), bounded output and time.
- Locking requires an LFS server with the locking API. When the server does not support it, Git
  LFS's own error is shown ("Locking is not supported by this server" or similar) and no lock is
  invented.

## Verification

`packages/services/test/gitLfs.test.ts` uses the installed Git LFS against a real local bare remote
(Git LFS's standalone file transfer for `file://` remotes): track, commit, push, clone without
content (`GIT_LFS_SKIP_SMUDGE=1`) shows pointers, pull materializes them, untrack, and the lock
commands report the server's refusal for a remote without a locking API. A test is skipped with a
reason when Git LFS is not installed. Locking against a real LFS server is not exercised in the
repository tests (no LFS server is available offline).

## Git hardening

Orvlet's own Git here is hardened as described in `specs/git-hardening.md`. Panel reads run at `read`; pull, push, lock, unlock, prune, track and untrack are `user-action`. A globally installed Git LFS keeps working at every level; an LFS filter installed only in the repository (`git lfs install --local`) is the repository's own program and runs for user actions once the user trusts the repository.
