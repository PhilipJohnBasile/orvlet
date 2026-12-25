import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { formatTimestamp } from "@orvlet/shared";
import { cleanupExpiredLogFiles, LOG_RETENTION_DAYS } from "./logRetention.js";
import { getAppConfigDir, maybeThrowInjectedFsFault } from "@orvlet/services/node";
import { LogFileWriter } from "./logFileWriter.js";
import { formatMainLogLine } from "./logLine.js";
import { sanitizeSensitiveLogContent } from "./logRedaction.js";

export function getLogDir() {
  const e2eLogDir =
    process.env.ORVLET_ENV === "test" ? process.env.ORVLET_E2E_RUNTIME_LOG_DIR?.trim() : undefined;
  if (e2eLogDir) {
    return e2eLogDir;
  }
  return join(getAppConfigDir(), "logs");
}

// Make sure that the log directory is present at the start
const LOG_DIR = getLogDir();
mkdirSync(LOG_DIR, { recursive: true });

const logRetentionResult = cleanupExpiredLogFiles(LOG_DIR);
if (logRetentionResult.failedFiles.length > 0) {
  safeConsoleWrite(
    "warn",
    `[log-retention] failed to delete expired logs from ${LOG_DIR}:`,
    logRetentionResult.failedFiles,
    `retentionDays=${LOG_RETENTION_DAYS}`,
  );
}

/** Size limit of one daily log file, in bytes (default 10 MiB); `ORVLET_MAIN_LOG_MAX_BYTES` may set 10,000 to 1 GiB. */
function resolveMaxLogFileBytes(): number | undefined {
  const value = Number(process.env.ORVLET_MAIN_LOG_MAX_BYTES);
  return Number.isInteger(value) && value >= 10_000 && value <= 1024 ** 3 ? value : undefined;
}

const logFileWriter = new LogFileWriter({
  ...(resolveMaxLogFileBytes() ? { maxFileBytes: resolveMaxLogFileBytes() } : {}),
  beforeAppend: (filePath) => maybeThrowInjectedFsFault({ operation: "appendFile", path: filePath }),
});

// Quit and crash both end in "exit": write what is still queued before the process goes away.
process.on("exit", () => logFileWriter.flushSync());

type LogLevel = "debug" | "info" | "warn" | "error";

function isBrokenPipeError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "EPIPE"
  );
}

function ignoreBrokenPipeStreamError(error: Error): void {
  // WDIO / dev runner It may be closed after the end stdout/stderr The pipe, then the main process log is still updating.
  // stream error It is an incident, try/catch Package console.log It is not necessarily to stand up; it is united EPIPE.
  if (!isBrokenPipeError(error)) {
    throw error;
  }
}

process.stdout.on("error", ignoreBrokenPipeStreamError);
process.stderr.on("error", ignoreBrokenPipeStreamError);

function safeConsoleWrite(level: LogLevel, ...args: unknown[]): void {
  const consoleFn =
    level === "error" ? console.error : level === "warn" ? console.warn : console.log;
  try {
    consoleFn(...args);
  } catch (error) {
    // dev After the script or father terminal is left, Electron main of stdout/stderr The pipeline may have been closed.
    // at this time console.* will throw EPIPE, It is not possible to let log output, in turn, kill the main process; the document log will continue to be written.
    if (!isBrokenPipeError(error)) {
      throw error;
    }
  }
}

function formatDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function write(level: LogLevel, source: string, ...args: unknown[]) {
  const now = new Date();
  const ts = formatTimestamp(now);
  const pid = process.pid;
  const message = args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ");
  // Credentials are redacted as the line is written, not only when logs are exported.
  const line = formatMainLogLine({ timestamp: ts, level, pid, source, message: sanitizeSensitiveLogContent(message) });
  const filePath = join(getLogDir(), `${formatDate(now)}.log`);

  // At the same time retained console output, easy to develop debugging; console Add time and PID, Compatible with the file format
  safeConsoleWrite(level, `[${ts}] [pid:${pid}] [${source}]`, ...args);

  // Queued and appended asynchronously; the directory is created once per daily file (logFileWriter.ts).
  logFileWriter.append(filePath, line);
}

/** Resolves once every Main log line written so far is in its file (before reading the log back). */
export function flushMainLog(): Promise<void> {
  return logFileWriter.flush();
}

/** Writes every queued Main log line synchronously; for fatal paths that end the process. */
export function flushMainLogSync(): void {
  logFileWriter.flushSync();
}

/**
 * main Log of the process, defaultly written ~/.orvlet/v2/logs/YYYY-MM-DD.log; E2E Testing use worker The exclusive catalogue.
 * At the same time retained console Exporting easy development
 */
export const logger = {
  // High frequency browser/CDP The protocol details are recorded only in local development, avoiding the production log volume and the command flow of the same number level.
  debug: (...args: unknown[]) => {
    if (process.env.NODE_ENV !== "production") {
      write("debug", "main", ...args);
    }
  },
  info: (...args: unknown[]) => write("info", "main", ...args),
  warn: (...args: unknown[]) => write("warn", "main", ...args),
  error: (...args: unknown[]) => write("error", "main", ...args),

  /** renderer Diary passed IPC After entering, call this method to write the same document */
  fromRenderer: (level: LogLevel, args: unknown[]) => write(level, "renderer", ...args),
};
