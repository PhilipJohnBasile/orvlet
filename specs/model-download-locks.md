# Model download and runtime install locks

Row 2253. Two Orvlet instances, or two launches in one instance, must never download, extract or install the same model or runtime at the same time.

## Rules

- A model download takes an exclusive advisory lock named after the destination folder, stored in `<models>/.orvlet-locks/<name>.lock` (`NamedFileLock`). The lock is a kernel `flock`, so it is released if the holder dies, including by SIGKILL.
- A second holder waits (polling, cancellable) and fails with a "busy" error after a timeout instead of proceeding.
- After acquiring the lock, a download first checks whether the folder was finished meanwhile. If so, it adopts the finished folder, removes its staging data and marks the download completed without transferring again.
- The pinned Node.js runtime install (`withInstallLock` in `remoteNodeRuntimeCache.ts`) uses an atomically created lock directory `node/.lock-<version>-<platform>` holding the owner pid. A lock whose pid is no longer alive is reclaimed. After acquiring, the cache is re-checked before downloading.
- Lock names are validated as plain file names; path separators and `..` are refused.

## Evidence

`NamedFileLockRow2253Tests` (real second process, SIGKILLed holder) and `tests/remote-node-runtime-install-lock.row2253.test.ts`.
