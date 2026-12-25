import { randomUUID } from "node:crypto";
import {
  ORVLET_PROCESS_DIAGNOSTIC_PREFIX,
  ORVLET_PROCESS_DIAGNOSTIC_NAME_MAX_CHARS,
  ORVLET_PROCESS_DIAGNOSTIC_MESSAGE_MAX_CHARS,
  ORVLET_PROCESS_DIAGNOSTIC_STACK_MAX_CHARS,
  type OrvletProcessDiagnostic,
} from "@orvlet/shared/process-diagnostic";
import { containProcessError } from "@orvlet/shared/process-error-containment";

interface CliProcessErrorBoundaryTarget {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
}

interface CliProcessErrorBoundaryOptions {
  onFatal: (reason: unknown) => void;
  target?: CliProcessErrorBoundaryTarget;
  stderr?: {
    write(chunk: string): unknown;
  };
}

interface MonitoredException {
  error: unknown;
  origin: string;
}

/**
 * Install the final process-level exception boundary for the CLI.
 *
 * First preserve a diagnosis, then deliver it to the entry lifecycle; unknown exceptions cannot keep the connection alive,
 * and must not be reported as a failed stderr write; the caller must install the stderr exit boundary first.
 */
export function installCliProcessErrorBoundary(
  options: CliProcessErrorBoundaryOptions,
): () => void {
  const target = options.target ?? (process as unknown as CliProcessErrorBoundaryTarget);
  const stderr = options.stderr ?? process.stderr;
  let monitoredException: MonitoredException | undefined;
  let fatal = false;
  const reportFatal = (
    kind: "uncaughtException" | "unhandledRejection",
    origin: string,
    reason: unknown,
  ) => {
    if (fatal) return;
    fatal = true;
    writeProcessErrorDiagnostic(stderr, kind, origin, reason);
    options.onFatal(reason);
  };

  const onUncaughtExceptionMonitor = (error: unknown, origin: unknown): void => {
    monitoredException = {
      error,
      origin: typeof origin === "string" ? origin : "uncaughtException",
    };
  };
  const onUncaughtException = (error: unknown): void => {
    const matchingMonitor = monitoredException?.error === error ? monitoredException : undefined;
    const origin = matchingMonitor ? matchingMonitor.origin : "uncaughtException";
    monitoredException = undefined;
    // In Node's strict mode, handling uncaughtException then triggers unhandledRejection.
    // Use a single rejection listener to avoid the same Promise error being reported with two different errorIds.
    if (origin === "unhandledRejection") return;
    // An error caused by extension code is recorded for that extension (specs/extensions.md).
    if (containProcessError(error)) return;
    reportFatal("uncaughtException", origin, error);
  };
  const onUnhandledRejection = (reason: unknown, promise?: unknown): void => {
    monitoredException = undefined;
    if (containProcessError(reason, promise)) return;
    reportFatal("unhandledRejection", "unhandledRejection", reason);
  };

  target.on("uncaughtExceptionMonitor", onUncaughtExceptionMonitor);
  target.on("uncaughtException", onUncaughtException);
  target.on("unhandledRejection", onUnhandledRejection);

  return () => {
    target.off("uncaughtExceptionMonitor", onUncaughtExceptionMonitor);
    target.off("uncaughtException", onUncaughtException);
    target.off("unhandledRejection", onUnhandledRejection);
    monitoredException = undefined;
  };
}

function writeProcessErrorDiagnostic(
  stderr: { write(chunk: string): unknown },
  kind: "uncaughtException" | "unhandledRejection",
  origin: string,
  reason: unknown,
): void {
  try {
    const detail = formatProcessError(reason).slice(0, ORVLET_PROCESS_DIAGNOSTIC_STACK_MAX_CHARS);
    const diagnostic: OrvletProcessDiagnostic = {
      version: 1,
      errorId: randomUUID(),
      kind,
      origin: origin === "unhandledRejection" ? origin : "uncaughtException",
      name: (reason instanceof Error ? reason.name || "Error" : "Error").slice(
        0,
        ORVLET_PROCESS_DIAGNOSTIC_NAME_MAX_CHARS,
      ),
      message: (reason instanceof Error ? reason.message : detail).slice(
        0,
        ORVLET_PROCESS_DIAGNOSTIC_MESSAGE_MAX_CHARS,
      ),
      ...(reason instanceof Error && reason.stack ? { stack: detail } : {}),
      occurredAt: Date.now(),
    };
    // Reason: the process only writes stderr when entering debug mode; the Electron SDK cannot catch subprocess exceptions.
    // Added a single structured event that the Host re-sends directly, retaining readable text compatible with the old Host and the crash tail.
    stderr.write(
      `${ORVLET_PROCESS_DIAGNOSTIC_PREFIX}${JSON.stringify(diagnostic)}\n[orvlet] process error kind=${kind} origin=${origin}\n${detail}\n`,
    );
  } catch {
    // Diagnostic output cannot again cross the abnormal boundaries of the process level.
  }
}

function formatProcessError(reason: unknown): string {
  if (reason instanceof Error) {
    return reason.stack || `${reason.name}: ${reason.message}`;
  }
  if (typeof reason === "string") {
    return reason;
  }
  try {
    const serialized = JSON.stringify(reason);
    return serialized === undefined ? String(reason) : serialized;
  } catch {
    return String(reason);
  }
}
