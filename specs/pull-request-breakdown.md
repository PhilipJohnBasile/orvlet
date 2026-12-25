# Pull request change breakdown and read cache

Ledger row 3211. Two small, local helpers for pull request review.

## Change breakdown

`@orvlet/shared/pull-request-breakdown` sorts a pull request's changed files into four kinds and counts files and lines
for each:

| Kind | A file is this when |
| --- | --- |
| generated | a lockfile (`pnpm-lock.yaml`, `package-lock.json`, `Cargo.lock`, …), a path under `dist/`, `build/`, `generated/`, `vendor/`, a `.min.js`, `.map`, `.snap`, `.pb.go` or `*.generated.*` file, or the first lines of its patch carry `@generated`, "DO NOT EDIT" or "auto-generated" |
| mechanical | a pure rename without a patch, or an edit whose removed and added lines are the same lines once whitespace is ignored (reformatting, reordering) |
| tests | a path under `test`, `tests`, `__tests__`, `spec`, `fixtures`, `e2e`, or named `*.test.*`, `*.spec.*`, `*_test.*`, `test_*.py`, `*Tests.swift` |
| code | everything else |

Generated wins over mechanical, mechanical over tests. A file whose patch GitHub did not return (binary or very large) is
not guessed to be mechanical. Line counts come from the patch (`+`/`-` lines). The review dialog shows one line above the
changed files, for example "1 code file (+2 −1) · 1 tests file (+3 −0)", naming only the kinds that are present.

## Read cache

`createGitHubService` keeps a short-lived snapshot (15 seconds, 64 entries) of the repository-wide pull request list so
opening the list again, or several panes asking at once, spawns neither Git nor `gh` a second time. Rules:

- Only a successful `listPullRequests` result is kept; a failure is never cached. A cached value is a copy.
- The branch's own pull request (`getPullRequest`) is not cached, because it depends on the checked-out branch.
- Calls known to be read-only leave the snapshot alone; every other call (create, edit, merge, reply, review, mark viewed,
  token changes, checkout, and any new method not on the read-only list) clears it before and after it runs, so a user never
  sees their own change missing.
- `createGitHubService({ readCache: false })` turns it off.

## Verification

- `packages/shared/test/pull-request-breakdown.row3211.test.ts`: classification and counts.
- `packages/services/test/githubReadCache.row3211.test.ts`: the cache (expiry, copies, failures) and the service with a
  stand-in `gh`: two lists run `gh` once, a write makes the next list read again, `readCache: false` reads every time.
- Not run: the breakdown line against a real GitHub pull request (needs a repository the owner approves for tests).
