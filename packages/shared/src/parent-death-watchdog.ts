/**
 * Parent-death watchdog for child processes that run in their own process group (specs/process-lifecycle.md).
 *
 * A child started with `detached: true` survives its parent: when Electron main, the Local Host or
 * the agent CLI is killed (SIGKILL, crash, out-of-memory), nothing is left to signal that group. The
 * watchdog wraps the command in a POSIX `sh` that
 *
 * 1. forks a small watcher that ignores SIGTERM/SIGHUP/SIGINT and blocks reading an extra pipe
 *    (fd 3) with the shell's `read` builtin (no external binary, so a sandboxed or minimal PATH
 *    does not matter) while the other end is held only by the parent;
 * 2. closes fd 3 and `exec`s the real command, so the command keeps the wrapper's pid, process
 *    group and stdio.
 *
 * The watcher reads EOF when the parent closes its end, which happens when the parent dies (the
 * kernel closes every descriptor of a dead process) or when the parent observes the child's exit
 * and destroys the pipe. It then sends SIGTERM to the whole process group, waits the grace period
 * and sends SIGKILL (which also ends the watcher). No polling, no timers in the parent.
 *
 * Every supported host (macOS, and Linux for remote workspaces) is POSIX. The `platform` option is
 * accepted from existing callers and not consulted.
 *
 * This module has no Node imports so it can be bundled into every runtime that spawns children.
 */

/** The descriptor number the wrapper reads in the child. The parent must pass stdio[3] = "pipe". */
export const PARENT_DEATH_WATCHDOG_FD = 3;

/** Seconds between SIGTERM and SIGKILL once the parent is gone. */
export const PARENT_DEATH_WATCHDOG_GRACE_SECONDS = 3;

/** argv[0] of the wrapper shell; visible in `ps` so the watcher is recognizable. */
export const PARENT_DEATH_WATCHDOG_NAME = "orvlet-parent-watchdog";

export function buildParentDeathWatchdogScript(
  graceSeconds: number = PARENT_DEATH_WATCHDOG_GRACE_SECONDS,
): string {
  const grace = Number.isFinite(graceSeconds) && graceSeconds >= 0 ? Math.floor(graceSeconds) : 3;
  return [
    `( trap '' TERM HUP INT; while read -r _ <&3; do :; done; kill -TERM 0 2>/dev/null; sleep ${grace} 2>/dev/null; kill -KILL 0 2>/dev/null ) </dev/null >/dev/null 2>&1 &`,
    "exec 3<&-",
    'exec "$@"',
  ].join("\n");
}

export interface ParentDeathWatchdogCommand {
  readonly file: string;
  readonly args: readonly string[];
  /** False when the platform does not support the watchdog; the command is unchanged. */
  readonly wrapped: boolean;
}

/**
 * Wraps `file args` so the child's process group ends when the parent dies. Only use it for a child
 * spawned with `detached: true` (its own process group) and `stdio[3] = "pipe"`; see
 * {@link withParentDeathWatchdogStdio} and {@link attachParentDeathWatchdog}.
 */
export function wrapWithParentDeathWatchdog(
  file: string,
  args: readonly string[],
  options: { platform?: string; shellPath?: string; graceSeconds?: number } = {},
): ParentDeathWatchdogCommand {
  const effectivePlatform =
    options.platform ?? (typeof process !== "undefined" ? process.platform : undefined);
  if (effectivePlatform === "win32") {
    return { file, args, wrapped: false };
  }
  return {
    file: options.shellPath ?? "/bin/sh",
    args: ["-c", buildParentDeathWatchdogScript(options.graceSeconds), PARENT_DEATH_WATCHDOG_NAME, file, ...args],
    wrapped: true,
  };
}

type StdioEntry = unknown;

/** Returns `stdio` extended so index 3 is the watchdog pipe. Entries 0-2 are kept as they are. */
export function withParentDeathWatchdogStdio(
  stdio: string | readonly StdioEntry[] | undefined,
): StdioEntry[] {
  const base: StdioEntry[] =
    stdio === undefined
      ? ["pipe", "pipe", "pipe"]
      : typeof stdio === "string"
        ? [stdio, stdio, stdio]
        : [...stdio];
  while (base.length < PARENT_DEATH_WATCHDOG_FD) base.push("pipe");
  base[PARENT_DEATH_WATCHDOG_FD] = "pipe";
  return base;
}

interface WatchdogPipe {
  destroy?(): void;
  unref?(): void;
}

interface WatchdogChild {
  readonly stdio?: ReadonlyArray<unknown>;
  once(event: "exit", listener: (...args: unknown[]) => void): unknown;
  once(event: "error", listener: (...args: unknown[]) => void): unknown;
}

/**
 * Keeps the parent's end of the watchdog pipe open for the child's lifetime without holding the
 * parent's event loop, and closes it when the child exits (which lets the watcher end the rest of
 * the group, if anything is left) or fails to spawn.
 */
export function attachParentDeathWatchdog(child: WatchdogChild): void {
  const pipe = child.stdio?.[PARENT_DEATH_WATCHDOG_FD] as WatchdogPipe | null | undefined;
  if (!pipe) return;
  pipe.unref?.();
  const close = () => {
    try {
      pipe.destroy?.();
    } catch {
      // Already closed.
    }
  };
  child.once("exit", close);
  child.once("error", close);
}

/**
 * Companion watcher for a child that cannot receive the fd 3 pipe (a pseudo-terminal session started
 * by node-pty, specs/interactive-terminals.md). Spawn it with `detached: true` and
 * `stdio[3] = "pipe"` right after the child started, pass it through
 * {@link attachParentDeathWatchdog}, and kill the watcher itself when the child ends normally.
 * On EOF of fd 3 (the parent died) it sends SIGTERM to the child's process group, waits the grace
 * period and sends SIGKILL.
 */
export function buildProcessGroupWatchdogScript(
  processGroupId: number,
  graceSeconds: number = PARENT_DEATH_WATCHDOG_GRACE_SECONDS,
): string {
  if (!Number.isInteger(processGroupId) || processGroupId <= 1) {
    throw new Error(`Invalid process group id: ${processGroupId}`);
  }
  const grace = Number.isFinite(graceSeconds) && graceSeconds >= 0 ? Math.floor(graceSeconds) : 3;
  return [
    "trap '' TERM HUP INT",
    "while read -r _ <&3; do :; done",
    `kill -TERM -${processGroupId} 2>/dev/null`,
    `sleep ${grace} 2>/dev/null`,
    `kill -KILL -${processGroupId} 2>/dev/null`,
    "exit 0",
  ].join("\n");
}

/** argv for {@link buildProcessGroupWatchdogScript}. */
export function processGroupWatchdogCommand(
  processGroupId: number,
  options: { platform?: string; shellPath?: string; graceSeconds?: number } = {},
): { file: string; args: string[] } | undefined {
  return {
    file: options.shellPath ?? "/bin/sh",
    args: ["-c", buildProcessGroupWatchdogScript(processGroupId, options.graceSeconds), PARENT_DEATH_WATCHDOG_NAME],
  };
}
