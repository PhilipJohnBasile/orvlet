/**
 * The world-read maximum limits.
 *
 * **Implemented in the driver, constants in the pure package.** There are two reasons to separate them: only the driver side can "not produce" —
 * let ripgrep stop at 2000 items rather than materialize a million items again. But the constant amounts belong to the contract, not to the driver's
 * private code: the engine and compilation sides must be able to declare them, whereas if a number is written only in the driver, the test can only copy it,
 * so one day the two values will not be equal.
 *
 * The strategy is to **reject the nodes** (`WorldReadCapExceeded`, which the script can `catch`), never to truncate and then flag.
 * Silently truncating gives the script an incomplete worldview, and the script will then go fetch the rest — that is the expensive step.
 */

/** The count for grep / git.diff / git.log is part of the contract (see the top of this module). */
export const WORLD_READ_CAPS = {
  /**
   * `files.glob` maximum number of matching files. glob has no cap of its own; the document system
   * port exposes the standard value for the UI tool (100, mtime takes effect silently — this registration forbids
   * "silent to the top"). Every world-read cap must be named here.
   */
  globMaxFiles: 2000,
  /** `files.grep` The maximum number of matches. */
  grepMaxMatches: 2000,
  /** `files.grep` The maximum number of bytes after results are sorted (along with the item-count limit; **reject first**). */
  grepMaxSerializedBytes: 256 * 1024,
  /** `git.diff` The maximum number of output lines. */
  gitDiffMaxBytes: 512 * 1024,
  /** `git.log` The maximum number of commits that can be requested; above that, a structured rejection rather than silently capping. */
  gitLogMaxCount: 100,
  /** `git.log` The number of entries when count is unspecified. */
  gitLogDefaultCount: 20,
  /** `world.run` The maximum number of stdout bytes (reject, do not cut; cap+1 and detect). */
  runStdoutMaxBytes: 256 * 1024,
  /** `world.run` The maximum number of stderr bytes (same as above). */
  runStderrMaxBytes: 256 * 1024,
  /** `world.run` The wall-clock time (ms) when `timeoutMs` is unspecified. **No upper limit**: designed for a really long-running test. */
  runDefaultTimeoutMs: 300_000,
} as const;
