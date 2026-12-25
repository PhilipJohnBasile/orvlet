// Keeps the Mac awake while a scheduled run is in flight (specs/scheduled-tasks.md "Keeping the
// Mac awake during a scheduled run"). Main owns the power-save blocker; Hosts report run activity.

/** A run that never reports its end stops holding the blocker after this long. */
export const SCHEDULED_RUN_KEEP_AWAKE_MAX_MS = 6 * 60 * 60 * 1000;

interface Timers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realTimers: Timers = {
  setTimeout: (callback, ms) => {
    const handle = setTimeout(callback, ms);
    handle.unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface ScheduledRunKeepAwake {
  report(activity: { hostKey: string; runId: string; active: boolean }): void;
  clearHost(hostKey: string): void;
  isActive(): boolean;
  activeRunIds(): string[];
}

/** `onChange` runs whenever `isActive()` may have changed; Main then reconciles its blocker. */
export function createScheduledRunKeepAwake(onChange: () => void, timers: Timers = realTimers): ScheduledRunKeepAwake {
  const runs = new Map<string, { hostKey: string; timer: unknown }>();
  const key = (hostKey: string, runId: string) => `${hostKey}\u0000${runId}`;
  const release = (entryKey: string) => {
    const entry = runs.get(entryKey);
    if (!entry) return;
    timers.clearTimeout(entry.timer);
    runs.delete(entryKey);
  };
  return {
    report({ hostKey, runId, active }) {
      const entryKey = key(hostKey, runId);
      release(entryKey);
      if (active) {
        runs.set(entryKey, {
          hostKey,
          timer: timers.setTimeout(() => {
            runs.delete(entryKey);
            onChange();
          }, SCHEDULED_RUN_KEEP_AWAKE_MAX_MS),
        });
      }
      onChange();
    },
    clearHost(hostKey) {
      for (const [entryKey, entry] of Array.from(runs.entries())) {
        if (entry.hostKey === hostKey) release(entryKey);
      }
      onChange();
    },
    isActive: () => runs.size > 0,
    activeRunIds: () => [...runs.keys()].map((entryKey) => entryKey.split("\u0000")[1] ?? entryKey),
  };
}
