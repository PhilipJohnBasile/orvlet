import { spawn } from "node:child_process";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";

export interface FoundationModelsProcessHandle {
  /** The port the helper reported in its readiness line ("listening on <host>:<port>"), if any. */
  readonly port?: number;
  stop(): Promise<void>;
}

const READINESS_PORT_PATTERN = /listening on\s+\S*:(\d{1,5})\b/;

/** The bound port from a readiness line such as "orvlet-foundation-models listening on 127.0.0.1:18090". */
export function parseFoundationModelsReadinessPort(output: string): number | undefined {
  const match = READINESS_PORT_PATTERN.exec(output);
  const port = match ? Number(match[1]) : NaN;
  return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : undefined;
}

/** Own a helper during both startup and normal operation, until its exit is observed. */
export async function startFoundationModelsProcess(options: {
  executablePath: string;
  args: string[];
  /** The helper's environment; defaults to this process's environment. */
  env?: NodeJS.ProcessEnv;
  /** Optional per-process bearer token written once to stdin when the helper runs with `--auth-stdin`. */
  authToken?: string;
  signal?: AbortSignal;
  logger: { warn: (message: string) => void };
  /** Called with the exit code when the helper exits before reporting readiness (3: address in use). */
  onEarlyExit?: (code: number | null) => void;
  /** Called when the helper exits after reporting readiness (e.g. unexpected crash). */
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
  startTimeoutMs?: number;
  forceKillDelayMs?: number;
  stopTimeoutMs?: number;
}): Promise<FoundationModelsProcessHandle | null> {
  if (options.signal?.aborted) return null;

  // The helper is an HTTP server that never stays blocked on stdin after startup, so it would survive
  // a killed Main. It runs in its own process group behind the parent-death watchdog, which ends it
  // when Main dies (specs/process-lifecycle.md).
  const launch = wrapWithParentDeathWatchdog(options.executablePath, options.args, {
    platform: process.platform,
  });
  const stdinMode = options.authToken ? "pipe" : "ignore";
  const child = spawn(launch.file, [...launch.args], {
    detached: launch.wrapped,
    ...(options.env ? { env: options.env } : {}),
    stdio: (launch.wrapped
      ? withParentDeathWatchdogStdio([stdinMode, "pipe", "pipe"])
      : [stdinMode, "pipe", "pipe"]) as ["ignore" | "pipe", "pipe", "pipe"],
  });
  if (launch.wrapped) attachParentDeathWatchdog(child);
  if (options.authToken && child.stdin) {
    child.stdin.on("error", () => undefined);
    child.stdin.end(`${options.authToken}\n`);
  }
  let didExit = false;
  const exited = new Promise<void>((resolve) => {
    const finish = () => {
      didExit = true;
      resolve();
    };
    child.once("exit", finish);
    // A spawn error has no live child process to terminate.
    child.once("error", finish);
  });
  let finishReadiness: (ready: boolean) => void = () => {};
  let stopPromise: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    finishReadiness(false);
    stopPromise = (async () => {
      if (didExit) return;
      let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        child.kill("SIGTERM");
        forceKillTimer = setTimeout(() => {
          if (!didExit) child.kill("SIGKILL");
        }, options.forceKillDelayMs ?? 1_000);
        await Promise.race([
          exited,
          new Promise<never>((_, reject) => {
            deadlineTimer = setTimeout(
              () => reject(new Error("Apple Foundation Models helper did not exit within its shutdown deadline.")),
              options.stopTimeoutMs ?? 3_000,
            );
          }),
        ]);
      } finally {
        clearTimeout(forceKillTimer);
        clearTimeout(deadlineTimer);
      }
    })();
    return stopPromise;
  };
  const onAbort = () => {
    void stop().catch((error: unknown) => {
      options.logger.warn(`[foundation-models] ${error instanceof Error ? error.message : String(error)}`);
    });
  };
  let readyPort: number | undefined;
  const ready = await new Promise<boolean>((resolve) => {
    let settled = false;
    let stdoutTail = "";
    const startTimeoutMs = options.startTimeoutMs ?? 20_000;
    const timer = setTimeout(() => {
      if (!settled) {
        options.logger.warn(`[foundation-models] bridge did not report readiness within ${startTimeoutMs} ms`);
      }
      finishReadiness(false);
    }, startTimeoutMs);
    finishReadiness = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutTail = (stdoutTail + chunk.toString("utf8")).slice(-4_096);
      // Readiness is the complete line, so a port split across chunks is read whole.
      const announced = stdoutTail.indexOf("listening on");
      const lineEnd = announced === -1 ? -1 : stdoutTail.indexOf("\n", announced);
      if (!settled && lineEnd !== -1) {
        readyPort = parseFoundationModelsReadinessPort(stdoutTail.slice(announced, lineEnd));
        finishReadiness(true);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      options.logger.warn(`[foundation-models] ${chunk.toString("utf8").trim()}`);
    });
    child.once("exit", (code, exitSignal) => {
      if (!settled) {
        // Behind the watchdog a missing or non-executable helper is the shell's exec failure
        // (126/127), not a spawn error.
        options.logger.warn(
          launch.wrapped && (code === 126 || code === 127)
            ? `[foundation-models] bridge failed to start: ${options.executablePath} could not be executed (exit code ${code})`
            : `[foundation-models] bridge exited early with code ${code ?? "null"}`,
        );
        options.onEarlyExit?.(code);
      } else {
        options.onExit?.(code, exitSignal);
      }
      finishReadiness(false);
    });
    child.once("error", (error) => {
      options.logger.warn(`[foundation-models] bridge failed to start: ${error.message}`);
      finishReadiness(false);
    });
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
  });

  void exited.then(() => options.signal?.removeEventListener("abort", onAbort));
  if (!ready || didExit || options.signal?.aborted) {
    await stop();
    return null;
  }
  return { ...(readyPort === undefined ? {} : { port: readyPort }), stop };
}
