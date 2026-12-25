// The per-process diagnostic recorder (specs/local-diagnostic-recording.md). It receives every log
// entry the process writes, keeps nothing while the preference is off, and appends redacted entries
// only while holding the diagnostics lock after reading the preference again. It never logs through
// the CLI logger (that would feed itself) and never opens a network connection.
import { homedir } from "node:os";
import { setProcessLogEntrySink } from "@orvlet/adapters/logging";
import { diagnosticEntryFromLog, type DiagnosticEntry } from "./diagnostic-entry.js";
import {
  appendDiagnosticLines,
  diagnosticPaths,
  readDiagnosticPreference,
  resolveDiagnosticsDirectory,
  withDiagnosticsLock,
  type DiagnosticPaths,
} from "./diagnostic-store.js";

export const FLUSH_INTERVAL_MS = 250;
export const PREFERENCE_TTL_MS = 1_000;
export const MAX_QUEUED_ENTRIES = 500;

export interface DiagnosticRecorderOptions {
  /** Where the recording lives; resolved once, lazily. */
  resolveDirectory: () => string | Promise<string>;
  /** This process's home folders, replaced wherever they appear (not only under /Users or /home). */
  homeDirectories?: readonly (string | undefined)[];
  pid?: number;
  now?: () => Date;
  setTimer?: (run: () => void, delayMs: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

export interface DiagnosticRecorder {
  /** A serialized log entry (the log file's JSON shape); cheap and synchronous. */
  record(log: Record<string, unknown>): void;
  /** Appends everything queued when the preference is on; drops it when off. */
  flush(): Promise<void>;
  /** Entries queued and not yet written (tests and the exit flush). */
  pending(): number;
  dispose(): void;
}

interface CachedPreference {
  enabled: boolean;
  checkedAt: number;
}

export function createDiagnosticRecorder(options: DiagnosticRecorderOptions): DiagnosticRecorder {
  const pid = options.pid ?? process.pid;
  const now = options.now ?? (() => new Date());
  const redaction = { homeDirectories: options.homeDirectories ?? [] };
  const setTimer = options.setTimer ?? ((run, delayMs) => setTimeout(run, delayMs).unref());
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  let paths: DiagnosticPaths | null = null;
  let queue: DiagnosticEntry[] = [];
  let dropped = 0;
  let timer: unknown;
  let cached: CachedPreference | null = null;
  let refreshing: Promise<void> | null = null;
  let flushing: Promise<void> | null = null;
  let disposed = false;

  const pathsFor = async () => (paths ??= diagnosticPaths(await options.resolveDirectory()));

  // The body starts in a later microtask: `refreshing` is assigned first, so a log entry the
  // resolution itself produces cannot re-enter refresh while this one is still resolving.
  const refresh = () => {
    refreshing ??= Promise.resolve().then(async () => {
      try {
        const read = await readDiagnosticPreference(await pathsFor());
        cached = { enabled: read.kind === "loaded" && read.preference.enabled, checkedAt: now().getTime() };
      } catch {
        cached = { enabled: false, checkedAt: now().getTime() };
      } finally {
        refreshing = null;
      }
      if (cached && !cached.enabled) {
        queue = [];
        dropped = 0;
      }
    });
  };

  const schedule = () => {
    if (timer !== undefined || disposed) return;
    timer = setTimer(() => {
      timer = undefined;
      void flush();
    }, FLUSH_INTERVAL_MS);
  };

  const enqueue = (entry: () => DiagnosticEntry) => {
    if (disposed) return;
    const at = now().getTime();
    if (cached && !cached.enabled && at - cached.checkedAt < PREFERENCE_TTL_MS) return;
    if (!cached || at - cached.checkedAt >= PREFERENCE_TTL_MS) refresh();
    if (queue.length >= MAX_QUEUED_ENTRIES) {
      dropped += 1;
      return;
    }
    queue.push(entry());
    schedule();
  };

  const writeQueued = async () => {
    const batch = queue;
    const droppedCount = dropped;
    queue = [];
    dropped = 0;
    if (batch.length === 0 && droppedCount === 0) return;
    const target = await pathsFor();
    // While off nothing is created, not even the folder or its lock.
    const quick = await readDiagnosticPreference(target);
    if (quick.kind !== "loaded" || !quick.preference.enabled) {
      cached = { enabled: false, checkedAt: now().getTime() };
      return;
    }
    await withDiagnosticsLock(target, async () => {
      // The preference is read again under the lock: after `disable` returns nothing is appended.
      const read = await readDiagnosticPreference(target);
      cached = { enabled: read.kind === "loaded" && read.preference.enabled, checkedAt: now().getTime() };
      if (read.kind !== "loaded" || !read.preference.enabled) return;
      // Entries logged before the preference was turned on are never recorded.
      const since = Date.parse(read.preference.changedAt);
      const accepted = batch.filter((entry) => !(Date.parse(entry.at) < since));
      if (droppedCount > 0) {
        accepted.push(
          diagnosticEntryFromLog(
            {
              timestamp: now().toISOString(),
              level: "warn",
              module: "cli.diagnostics",
              event: "diagnostics.dropped",
              message: `${droppedCount} diagnostic entries were dropped because they arrived faster than they could be written.`,
            },
            pid,
            now,
            redaction,
          ),
        );
      }
      await appendDiagnosticLines(target, accepted.map((entry) => JSON.stringify(entry)), read.preference.maxBytes);
    });
  };

  const flush = (): Promise<void> => {
    const run = (flushing ?? Promise.resolve()).then(async () => {
      try {
        await writeQueued();
      } catch {
        // Diagnostics never break the agent; a failed append loses this batch only.
      }
    });
    flushing = run.finally(() => {
      if (flushing === run) flushing = null;
    });
    return run;
  };

  return {
    record: (log) => enqueue(() => diagnosticEntryFromLog(log, pid, now, redaction)),
    flush,
    pending: () => queue.length,
    dispose: () => {
      disposed = true;
      if (timer !== undefined) clearTimer(timer);
      timer = undefined;
      queue = [];
    },
  };
}

/** The coarse command kind recorded in `process-start` (never prompt text or paths). */
export function diagnosticCommandKind(argv: readonly string[]): string {
  const known = ["app-server", "agent-server", "acp", "exec", "review", "tui", "plugins", "plugin", "skills", "commands", "doctor"];
  const first = argv.find((arg) => !arg.startsWith("-"));
  if (argv.includes("-p") || argv.includes("--prompt")) return "prompt";
  if (first && known.includes(first)) return first;
  return argv.length === 0 || !first ? "tui" : "other";
}

/**
 * Installs one recorder for this agent process (the CLI entry calls it, like the offline guard): the
 * logger forwards every entry to it, and it records `process-start` now and `process-exit` when the
 * event loop drains. Returns the recorder.
 */
export function installDiagnosticRecorderForProcess(input: {
  argv: readonly string[];
  cliVersion: string;
  env: NodeJS.ProcessEnv;
}): DiagnosticRecorder {
  const recorder = createDiagnosticRecorder({
    resolveDirectory: () => resolveDiagnosticsDirectory(input.env),
    homeDirectories: [input.env.HOME, homedir()],
  });
  setProcessLogEntrySink((entry) => recorder.record(entry));
  const startedAt = Date.now();
  recorder.record({
    timestamp: new Date(startedAt).toISOString(),
    level: "info",
    module: "cli.diagnostics",
    event: "process-start",
    message: "Orvlet agent process started",
    context: {
      cliVersion: input.cliVersion,
      command: diagnosticCommandKind(input.argv),
      platform: process.platform,
      arch: process.arch,
      node: process.version,
    },
  });
  let exitRecorded = false;
  process.on("beforeExit", (code) => {
    if (!exitRecorded) {
      exitRecorded = true;
      recorder.record({
        timestamp: new Date().toISOString(),
        level: "info",
        module: "cli.diagnostics",
        event: "process-exit",
        message: "Orvlet agent process exited",
        durationMs: Date.now() - startedAt,
        context: { exitCode: typeof code === "number" ? code : 0 },
      });
    }
    // Writes what is left; when nothing is queued this schedules no work, so the process can end.
    if (recorder.pending() > 0) void recorder.flush();
  });
  return recorder;
}
