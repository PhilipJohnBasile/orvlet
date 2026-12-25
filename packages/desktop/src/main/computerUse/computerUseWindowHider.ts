/**
 * Foreground computer use hides the other apps' windows and restores them when it finishes
 * (specs/computer-use.md, "Hide other apps while the agent works", row 1885).
 *
 * Only regular apps are hidden, never Orvlet itself or an app the agent has used in this run, and
 * only the apps this module hid are restored: an app the user had already hidden stays hidden.
 * **Unhide apps when finished** (default on) controls the restore; when it is off the apps stay
 * hidden and are forgotten. No Electron import: the helper-backed port is injected.
 */
import { isComputerUseReadOnlyMethod } from "@orvlet/shared";
import type { ComputerUseHelperClient } from "./computerUseHelperClient.js";

export interface WindowHiderPort {
  /** Hides every other regular app and returns the processes it hid. */
  hideOthers(keepPids: readonly number[]): Promise<readonly number[]>;
  /** Unhides these processes if they are still running and hidden; returns those it unhid. */
  unhide(pids: readonly number[]): Promise<readonly number[]>;
}

export interface ForegroundWindowHider {
  /** Called before foreground input to `targetPid`; idempotent while the target is already kept visible. */
  begin(targetPid: number | undefined): Promise<void>;
  /** Called when the agent finishes, is stopped, the screen locks or the app quits. */
  end(reason: "finished" | "stopped" | "locked" | "quit"): Promise<void>;
  /** Processes currently hidden by this module. */
  hiddenPids(): readonly number[];
}

export function createForegroundWindowHider(options: {
  port: WindowHiderPort;
  /** Orvlet's own processes: never hidden. */
  hostPids: readonly number[];
  /** The user's "Unhide apps when finished" choice, read when a run ends. */
  unhideWhenFinished(): boolean | Promise<boolean>;
  logger: { info(message: string): void; warn(message: string): void };
}): ForegroundWindowHider {
  const keep = new Set<number>(options.hostPids);
  const hidden = new Set<number>();
  const used = new Set<number>();
  // Calls are serialized so an end never overlaps a begin of the next run.
  let queue: Promise<void> = Promise.resolve();
  const serialized = (work: () => Promise<void>): Promise<void> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  return {
    begin(targetPid) {
      if (targetPid === undefined || !Number.isInteger(targetPid) || targetPid <= 0) return Promise.resolve();
      return serialized(async () => {
        if (used.has(targetPid) && hidden.size > 0) return;
        used.add(targetPid);
        const keepPids = [...keep, ...used];
        try {
          for (const pid of await options.port.hideOthers(keepPids)) hidden.add(pid);
          options.logger.info(`[computer-use] hid ${hidden.size} other app(s) during foreground control`);
        } catch (error) {
          // Hiding is a convenience: a failure never blocks the action the user approved.
          options.logger.warn(`[computer-use] hiding other apps failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      });
    },
    end(reason) {
      return serialized(async () => {
        const pids = [...hidden];
        hidden.clear();
        used.clear();
        if (pids.length === 0) return;
        let restore = true;
        try {
          restore = await options.unhideWhenFinished();
        } catch {
          restore = true; // an unreadable setting restores: the safer default for the user's windows
        }
        if (!restore) {
          options.logger.info(`[computer-use] left ${pids.length} app(s) hidden (${reason}): Unhide apps when finished is off`);
          return;
        }
        try {
          const restored = await options.port.unhide(pids);
          options.logger.info(`[computer-use] restored ${restored.length} app(s) (${reason})`);
        } catch (error) {
          options.logger.warn(`[computer-use] restoring hidden apps failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      });
    },
    hiddenPids: () => [...hidden],
  };
}

/** Input that moves the foreground: not observation, and not an accessibility-only background action. */
export function isForegroundInput(command: { method: string; background?: boolean }): boolean {
  return !isComputerUseReadOnlyMethod(command.method) && command.background !== true;
}

/** The hider wired to the Computer Use helper's `hideOtherApps` and `unhideApps` methods. */
export function createHelperWindowHider(options: Omit<Parameters<typeof createForegroundWindowHider>[0], "port"> & {
  getHelper(): ComputerUseHelperClient;
}): ForegroundWindowHider {
  const { getHelper, ...rest } = options;
  return createForegroundWindowHider({
    ...rest,
    port: {
      hideOthers: async (keepPids) =>
        ((await getHelper().request("hideOtherApps", { keepPids: [...keepPids] }, { timeoutMs: 5_000 })) as { hiddenPids?: number[] }).hiddenPids ?? [],
      unhide: async (pids) =>
        ((await getHelper().request("unhideApps", { pids: [...pids] }, { timeoutMs: 5_000 })) as { unhiddenPids?: number[] }).unhiddenPids ?? [],
    },
  });
}
