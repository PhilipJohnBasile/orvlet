import { takeCoverage } from "node:v8";

const DEFAULT_SHUTDOWN_CLEANUP_TIMEOUT_MS = 2_000;
export const DEFAULT_CLI_CLEANUP_TIMEOUT_MS = 6_000;
const DEFAULT_CLI_EXIT_WATCHDOG_TIMEOUT_MS = 1_000;
const SIGNAL_EXIT_CODES: Partial<Record<NodeJS.Signals, number>> = {
  SIGHUP: 129,
  SIGINT: 130,
  SIGTERM: 143,
};

type SignalListener = () => void;

export interface CliShutdownProcess {
  platform: NodeJS.Platform;
  off(signal: NodeJS.Signals, listener: SignalListener): unknown;
  once(signal: NodeJS.Signals, listener: SignalListener): unknown;
}

interface CliShutdownOptions {
  abort?: (signal: NodeJS.Signals) => void;
  cleanup: () => Promise<void> | void;
  cleanupTimeoutMs?: number;
  exitProcess?: (code: number) => void;
  process?: CliShutdownProcess;
}

interface CliExitWatchdogOptions {
  exitCode: number;
  exitProcess?: (code: number) => void;
  timeoutMs?: number;
}

export function registerCliShutdownHandlers(options: CliShutdownOptions): () => void {
  const signalTarget = options.process ?? process;
  const exitProcess = options.exitProcess ?? ((code: number) => process.exit(code));
  const cleanupTimeoutMs = Math.max(
    0,
    Math.trunc(options.cleanupTimeoutMs ?? DEFAULT_SHUTDOWN_CLEANUP_TIMEOUT_MS),
  );
  const signals = shutdownSignals(signalTarget.platform);
  const listeners: Array<[NodeJS.Signals, SignalListener]> = [];
  let disposed = false;
  let shuttingDown = false;

  const unregister = () => {
    if (disposed) return;
    disposed = true;
    for (const [signal, listener] of listeners) {
      signalTarget.off(signal, listener);
    }
  };

  const shutdown = async (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    // detached shell processes form their own process group, so parent
    // process shutdown must explicitly close the app before Node exits.
    options.abort?.(signal);
    await runCliCleanupWithTimeout(options.cleanup, cleanupTimeoutMs);
    await flushE2ECoverage();
    unregister();
    exitProcess(exitCodeForSignal(signal));
  };

  for (const signal of signals) {
    const listener = () => {
      void shutdown(signal);
    };
    signalTarget.once(signal, listener);
    listeners.push([signal, listener]);
  }

  return unregister;
}

export async function flushE2ECoverage(): Promise<void> {
  if (process.env.ORVLET_E2E_COVERAGE !== "1" || !process.env.NODE_V8_COVERAGE?.trim()) {
    return;
  }
  try {
    // Agent shutdown The final call process.exit, SIGTERM The path is not reliable
    // NODE_V8_COVERAGE Automatic discharge; only in E2E coverage Models are updated.
    takeCoverage();
    // takeCoverage I will give the writing to you V8 Background task; immediately process.exit Only coincidence remains readiness
    // marker. coverage The mode leaves a short window, normal CLI shutdown No increased delay.
    await new Promise<void>((resolve) => setTimeout(resolve, 500));
  } catch {
    // coverage It is a diagnosis product, writing failure cannot be blocked CLI There is a process of withdrawal.
  }
}

function shutdownSignals(_platform: NodeJS.Platform): NodeJS.Signals[] {
  return ["SIGINT", "SIGTERM", "SIGHUP"];
}

function exitCodeForSignal(signal: NodeJS.Signals): number {
  return SIGNAL_EXIT_CODES[signal] ?? 1;
}

export async function runCliCleanupWithTimeout(
  cleanup: () => Promise<void> | void,
  timeoutMs: number,
): Promise<void> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    const cleanupPromise = Promise.resolve().then(cleanup);
    if (timeoutMs === 0) {
      await cleanupPromise;
      return;
    }

    await Promise.race([
      cleanupPromise,
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, timeoutMs);
        timeout.unref?.();
      }),
    ]);
  } catch {
    // Shutdown cleanup is best-effort; exiting should not be blocked by a
    // failing adapter close path.
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export function scheduleCliExitWatchdog(options: CliExitWatchdogOptions): () => void {
  const exitProcess = options.exitProcess ?? ((code: number) => process.exit(code));
  const timeoutMs = Math.max(
    1,
    Math.trunc(options.timeoutMs ?? DEFAULT_CLI_EXIT_WATCHDOG_TIMEOUT_MS),
  );
  const timer = setTimeout(() => {
    // Normal run() It may remain unknown after completion pipe/socket handle. watchdog
    // only when event loop to deadline It is still not expired, so it does not delay the natural way of withdrawal.
    void flushE2ECoverage().finally(() => exitProcess(options.exitCode));
  }, timeoutMs);
  timer.unref?.();
  return () => clearTimeout(timer);
}
