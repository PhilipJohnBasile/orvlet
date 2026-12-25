# Workspace file watcher and directory reads (rows 2084, 3318)

## Behavior

- `IFileWatcherService.watch` debounces change events (150 ms) and arms an independent non-resetting
  max-wait timer (1,000 ms default, row 3318) so continuous writes faster than the debounce window
  still flush periodically rather than starving subscribers. Writes the host's own Git reads cause
  are dropped before they reach the debounce: inside a `.git` directory the top-level `*.lock` files
  (the `index.lock` that `git status` takes), `objects/`, `gc.log`, `gc.pid` and
  `fsmonitor--daemon/` (`isHostGitReadNoise`). Real changes (`HEAD`, `index`, `refs/`, working
  files) still fire. The `index` file itself is not filtered because staging from a terminal must
  still refresh the view.
- On `watch`, `IFileWatcherService` records the watched target's symlink-followed identity
  `(dev, ino, isDirectory)` via `stat` (row 3318). When a flush batch saw any `rename` event, the
  watcher re-stats the watched path once at flush time: if the path no longer exists or its
  `(dev, ino, isDirectory)` changed (for example the directory was moved or replaced while `fs.watch`
  remained attached to the displaced inode), the watcher emits one final change event without a
  single `changedPath` and closes itself instead of reporting displaced-inode events under the old
  path. New events arriving during the async `stat` check stay queued for the next flush without
  dropping or duplicating notifications.
- When the operating system's watch limit is exhausted (`ENOSPC`, `EMFILE`, `ENFILE`) `watch` fails with
  a clear message that says changes will not refresh automatically, and an already running watcher that
  hits the limit fires one final event with `degraded: "watch-limit"` and is cleaned up. Nothing retries.
- The Git auto-refresh hook (`useGitAutoRefresh`) shows one warning toast per window when `watch` fails with the limit message or a watcher reports `degraded: "watch-limit"`, and never retries. The host's own `git` reads run with `GIT_OPTIONAL_LOCKS=0` (`--no-optional-locks`), so a `git status` does not rewrite `.git/index`; a test proves repeated host status reads fire no watcher event.
- `IFileService.readdir` (`packages/services/src/file/fileService.ts`, row 3318) coalesces
  in-flight directory reads per normalized path (`resolve(path)` for ordinary paths), bounds concurrent active
  directory reads to 2 slots (strictly below Node's default 4 libuv threads so other Host file
  operations never starve), and evicts any active read that exceeds the stale-flight deadline
  (30,000 ms default, such as a blocked macOS TCC folder permission prompt or an unresponsive
  network mount), rejecting its waiting callers with a timeout error and releasing the slot so
  sibling directories and subsequent retries are never wedged forever. Entries are removed
  immediately on settlement and never cache results.

## Concurrent reads through parent segments (row 3471)

`readdir` must never share results across different physical directories. On POSIX a path
such as `left/link/..` can select the parent of a symlink target in `right`. Collapsing
`link/..` before asking the filesystem would mix up these callers and return incorrect child paths.
Keep paths containing a parent segment separate from their lexical simplifications. Resolve
the physical directory within the bounded read, hold worktree use admission for that directory,
and build child paths from the directory actually read. A missing component fails the read.
An empty input cannot share a successful read of the current working directory.

## Verification

- `packages/services/test/fileServiceDirectoryIdentity.row3471.test.ts` checks both request orders,
  same-named children with distinct contents, missing components, and worktree admission.

- `packages/services/test/fileWatcherGitNoise.row2084.test.ts` (5 tests): classification of noisy and real paths, error-code detection, a live recursive watcher on a temporary directory (lock-file write ignored, real write reported), the host's own `git status` reads on a repository with a stale index firing no event, and an injected `watchImpl` that throws or emits `ENOSPC` (clear start failure; one `degraded` event; no second `watch` call).
- `packages/services/test/fileServiceAndWatcherHardening.row3318.test.ts`: `FileService.readdir` coalescing for stalled directory reads (and no caching after settlement), `FileWatcherService` anti-starvation max-wait flush under continuous writes, and `rename`-triggered `(dev, ino, isDirectory)` verification closing watchers whose directory was moved or replaced.
