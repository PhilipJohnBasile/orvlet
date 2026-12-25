/**
 * Owns the shutdown of iOS Simulators the app booted (specs/browser-pane-refresh-2026-10.md,
 * "Simulator ownership, consent and auto-shutdown", row 1808). The policy is the pure
 * `simulator-lifecycle` module in shared; this applies renderer events to it, keeps the 10-minute
 * detach timer and runs `simctl shutdown`. It never shuts down a simulator the user booted, and it
 * keeps no task or session state beyond the leases of this run (Main owns processes, not sessions).
 */
import {
  applySimulatorLifecycle,
  nextIdleShutdownAt,
  parseSimulatorLifecycleEvent,
  simulatorsToShutdown,
  type SimulatorLease,
  type SimulatorLifecycleEvent,
  type SimulatorShutdownReason,
} from "@orvlet/shared";
import { detectMobileDeviceTools, runMobileDeviceCommand } from "@orvlet/shared/mobile-devices-node";

export interface SimulatorLifecycleManager {
  /** Validates and applies an event from a renderer. Returns whether it was valid. */
  handle(event: unknown): boolean;
  /** The current leases (read-only copy). */
  leases(): SimulatorLease[];
  /** Quit: shuts down every simulator the app booted. */
  shutdownForQuit(): Promise<string[]>;
  dispose(): void;
  /** Resolves when pending shutdowns have finished (tests). */
  idle(): Promise<void>;
}

export function createSimulatorLifecycleManager(options: {
  /** Shuts the simulator down; rejects when it cannot. */
  shutdown(udid: string): Promise<void>;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  logger?: { info(message: string): void; warn(message: string): void };
}): SimulatorLifecycleManager {
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? ((callback, ms) => {
    const timer = setTimeout(callback, ms);
    timer.unref?.();
    return timer;
  });
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  let leases: SimulatorLease[] = [];
  let timer: unknown;
  let pending: Promise<void> = Promise.resolve();

  const shutdownAll = (udids: readonly string[], why: string): Promise<string[]> => {
    const work = pending.then(async () => {
      const done: string[] = [];
      for (const udid of udids) {
        try {
          await options.shutdown(udid);
          done.push(udid);
          options.logger?.info(`[simulator] shut down a simulator the app booted (${why})`);
        } catch {
          options.logger?.warn(`[simulator] shutting down a simulator failed (${why})`);
        }
        leases = applySimulatorLifecycle(leases, { kind: "shutdown", udid });
      }
      return done;
    });
    pending = work.then(() => undefined, () => undefined);
    return work;
  };

  const schedule = (): void => {
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
    const due = nextIdleShutdownAt(leases);
    if (due === undefined) return;
    timer = setTimer(() => {
      timer = undefined;
      const reason: SimulatorShutdownReason = { kind: "idle", now: now() };
      void shutdownAll(simulatorsToShutdown(leases, reason), "10 minutes after detach").finally(schedule);
    }, Math.max(0, due - now()));
  };

  return {
    handle(raw) {
      const event: SimulatorLifecycleEvent | undefined = parseSimulatorLifecycleEvent(raw);
      if (!event) return false;
      if (event.kind === "session-archived") {
        // Archive: the session's own simulators go, then its leases are forgotten.
        void shutdownAll(simulatorsToShutdown(leases, { kind: "archive", sessionId: event.sessionId }), "session archived");
        leases = applySimulatorLifecycle(leases, event);
      } else {
        leases = applySimulatorLifecycle(leases, event);
      }
      schedule();
      return true;
    },
    leases: () => leases.map((lease) => ({ ...lease })),
    shutdownForQuit: () => shutdownAll(simulatorsToShutdown(leases, { kind: "quit" }), "quit"),
    dispose() {
      if (timer !== undefined) clearTimer(timer);
      timer = undefined;
    },
    idle: () => pending,
  };
}

const SHUTDOWN_TIMEOUT_MS = 60_000;

/** The real `simctl shutdown`; a device that is already shut down is not an error. */
export async function shutdownSimulatorWithSimctl(udid: string): Promise<void> {
  const tools = await detectMobileDeviceTools();
  if (!tools.simctl) throw new Error("simctl was not found");
  const result = await runMobileDeviceCommand(tools.simctl, ["shutdown", udid], { timeoutMs: SHUTDOWN_TIMEOUT_MS, maxStdoutBytes: 64 * 1024 });
  if (result.exitCode !== 0 && !/current state: Shutdown/iu.test(result.stderr.toString())) {
    throw new Error(`simctl shutdown exited with ${result.exitCode}`);
  }
}
