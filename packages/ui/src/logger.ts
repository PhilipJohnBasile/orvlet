import { formatLogPrefix } from "@orvlet/shared";

export type LogLevel = "debug" | "info" | "warn" | "error";

type DesktopLogLevel = Exclude<LogLevel, "debug">;

type DesktopLogBridgeWindow = Window & {
  orvlet?: {
    log?: (level: DesktopLogLevel, args: unknown[]) => void;
  };
};

function isRendererProductionBuild(): boolean {
  const viteProduction =
    ((import.meta as ImportMeta & { env?: { readonly PROD?: boolean } }).env ?? {}).PROD === true;
  // Vitest replaces import.meta.env.PROD during the transform stage, and the NODE_ENV fallback drives the production branch
  // so it can be tested; the actual renderer build still relies on Vite's PROD flag to be accurate.
  return (
    viteProduction || (typeof process !== "undefined" && process.env.NODE_ENV === "production")
  );
}

function isRendererLoggingDisabled(): boolean {
  return (
    (
      globalThis as typeof globalThis & {
        __ORVLET_RENDERER_DISABLE_LOGGING__?: boolean;
      }
    ).__ORVLET_RENDERER_DISABLE_LOGGING__ === true
  );
}

const consoleFns: Record<LogLevel, (...args: unknown[]) => void> = {
  debug: console.debug,
  info: console.log,
  warn: console.warn,
  error: console.error,
};

function isLoggerLevelEnabled(_level: LogLevel): boolean {
  // In a production renderer build all log levels are disabled; the exposed guard lets the caller exit before building a heavy payload.
  return !isRendererProductionBuild() && !isRendererLoggingDisabled();
}

function log(level: LogLevel, ...args: unknown[]) {
  // In a production renderer build the logger is a direct no-op, avoiding console formatting, IPC forwarding, and slow disk writes on the main thread.
  if (!isLoggerLevelEnabled(level)) {
    return;
  }
  consoleFns[level](formatLogPrefix("ui"), ...args);
  // The ui package is typechecked separately and cannot assume the desktop renderer injects window.orvlet,
  // and the Electron bridge only accepts info/warn/error; passing debug through would make the type diverge from the host contract.
  // This is clearly a shortened bridge form; only the levels actually supported by the main process are forwarded.
  if (level !== "debug" && typeof window !== "undefined") {
    // tabStore is a purely front-end state module and will now log info in Vitest's Node environment.
    // Unconditional access to window here would make logging throw a ReferenceError in tests,
    // Otherwise, investigating a problem would introduce new test noise; first confirm we are running in a browser environment, then go through the desktop bridge.
    (window as DesktopLogBridgeWindow).orvlet?.log?.(level, args);
  }
}

function lifecycleLog(level: DesktopLogLevel, ...args: unknown[]) {
  // By default, the production package retains only a minimal lifecycle diagnostic to avoid reopening message flow logs.
  // Tests and fault injection can still disable all renderer logging through a visible global switch.
  if (isRendererLoggingDisabled()) {
    return;
  }
  if (isRendererProductionBuild()) {
    if (typeof window !== "undefined") {
      (window as DesktopLogBridgeWindow).orvlet?.log?.(level, args);
    }
    return;
  }
  log(level, ...args);
}

export const logger = {
  debug: (...args: unknown[]) => log("debug", ...args),
  info: (...args: unknown[]) => log("info", ...args),
  warn: (...args: unknown[]) => log("warn", ...args),
  error: (...args: unknown[]) => log("error", ...args),
  lifecycle: {
    info: (...args: unknown[]) => lifecycleLog("info", ...args),
    warn: (...args: unknown[]) => lifecycleLog("warn", ...args),
    error: (...args: unknown[]) => lifecycleLog("error", ...args),
  },
  /** Frontend logs with a traceId, used to trace the entire link */
  trace: (traceId: string, level: LogLevel, ...args: unknown[]) => {
    log(level, `[trace:${traceId}]`, ...args);
  },
};

/**
 * Diagnostic logger for renderer process memory and performance.
 * Forwards entries to the main process log bridge in desktop mode; no-ops in web mode.
 */
export function logMemoryDiagnostics(line: string): void {
  if (isRendererLoggingDisabled()) {
    return;
  }
  if (typeof window !== "undefined") {
    const bridge = (window as DesktopLogBridgeWindow).orvlet?.log;
    if (bridge) {
      bridge("info", [line]);
      return;
    }
  }
  if (!isRendererProductionBuild()) {
    consoleFns.info(formatLogPrefix("ui"), line);
  }
}
