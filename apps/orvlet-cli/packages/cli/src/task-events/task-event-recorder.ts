// The per-process task event recorder (specs/local-task-event-archive.md). The agent runtime hands
// it task lifecycle facts; it keeps nothing while the archive preference is off and appends facts
// only under the archive lock after reading the preference again. It never logs through the CLI
// logger and never opens a network connection.
import { setProcessTaskLifecycleSink, type TaskLifecycleFact } from "@orvlet/core";
import {
  appendTaskEventFacts,
  readTaskEventPreference,
  resolveTaskEventsDirectory,
  taskEventPaths,
  type AppendResult,
  type TaskEventFact,
  type TaskEventPaths,
} from "./task-event-store.js";

export const FLUSH_INTERVAL_MS = 250;
export const PREFERENCE_TTL_MS = 1_000;
export const MAX_QUEUED_FACTS = 500;

export interface TaskEventRecorderOptions {
  resolveDirectory: () => string | Promise<string>;
  now?: () => Date;
  setTimer?: (run: () => void, delayMs: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

export interface TaskEventRecorder {
  record(fact: TaskEventFact): void;
  /** Appends everything queued when the preference is on; drops it when off. */
  flush(): Promise<AppendResult | null>;
  pending(): number;
  dispose(): void;
}

export function createTaskEventRecorder(options: TaskEventRecorderOptions): TaskEventRecorder {
  const now = options.now ?? (() => new Date());
  const setTimer = options.setTimer ?? ((run, delayMs) => setTimeout(run, delayMs).unref());
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  let paths: TaskEventPaths | null = null;
  let queue: TaskEventFact[] = [];
  let timer: unknown;
  let cached: { enabled: boolean; checkedAt: number } | null = null;
  let refreshing: Promise<void> | null = null;
  let flushing: Promise<AppendResult | null> | null = null;
  let disposed = false;

  const pathsFor = async () => (paths ??= taskEventPaths(await options.resolveDirectory()));

  // The body starts in a later microtask: `refreshing` is assigned first, so a log entry the
  // resolution itself produces cannot re-enter refresh while this one is still resolving.
  const refresh = () => {
    refreshing ??= Promise.resolve().then(async () => {
      try {
        const read = await readTaskEventPreference(await pathsFor());
        cached = { enabled: read.kind === "loaded" && read.preference.enabled, checkedAt: now().getTime() };
      } catch {
        cached = { enabled: false, checkedAt: now().getTime() };
      } finally {
        refreshing = null;
      }
      if (cached && !cached.enabled) queue = [];
    });
  };

  const schedule = () => {
    if (timer !== undefined || disposed) return;
    timer = setTimer(() => {
      timer = undefined;
      void flush();
    }, FLUSH_INTERVAL_MS);
  };

  const flush = (): Promise<AppendResult | null> => {
    const run = (flushing ?? Promise.resolve(null)).then(async () => {
      const batch = queue;
      queue = [];
      if (batch.length === 0) return null;
      try {
        const result = await appendTaskEventFacts(await pathsFor(), batch, now);
        if (result.off) cached = { enabled: false, checkedAt: now().getTime() };
        return result;
      } catch {
        // The archive never breaks a task; a failed append loses this batch only.
        return null;
      }
    });
    flushing = run.finally(() => {
      if (flushing === run) flushing = null;
    });
    return run;
  };

  return {
    record: (fact) => {
      if (disposed) return;
      const at = now().getTime();
      if (cached && !cached.enabled && at - cached.checkedAt < PREFERENCE_TTL_MS) return;
      if (!cached || at - cached.checkedAt >= PREFERENCE_TTL_MS) refresh();
      // Facts beyond the queue bound are dropped; the archive is a record of outcomes, not a log stream.
      if (queue.length >= MAX_QUEUED_FACTS) return;
      queue.push(fact);
      schedule();
    },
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

function factFromLifecycle(fact: TaskLifecycleFact): TaskEventFact {
  return { ...fact };
}

/**
 * Installs one recorder for this agent process (the CLI entry calls it next to the diagnostic
 * recorder): the agent runtime forwards every task lifecycle fact to it, and what is queued is
 * written when the event loop drains.
 */
export function installTaskEventRecorderForProcess(input: { env: NodeJS.ProcessEnv }): TaskEventRecorder {
  const recorder = createTaskEventRecorder({ resolveDirectory: () => resolveTaskEventsDirectory(input.env) });
  setProcessTaskLifecycleSink((fact) => recorder.record(factFromLifecycle(fact)));
  process.on("beforeExit", () => {
    if (recorder.pending() > 0) void recorder.flush();
  });
  return recorder;
}
