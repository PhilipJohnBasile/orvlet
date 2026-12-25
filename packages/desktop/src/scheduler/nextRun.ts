// The upcoming scheduled runs the desktop scheduler reports to Main (specs/scheduled-tasks.md,
// "Waking the Mac"). Pure apart from the injected list and post.

/** How far ahead runs are reported (a Schedule wakes click covers this window). */
export const UPCOMING_RUNS_HORIZON_MS = 48 * 60 * 60 * 1000;
/** At most this many upcoming runs are reported. */
export const UPCOMING_RUNS_MAX = 24;

export interface NextRunCandidate {
  enabled: boolean;
  nextRunAt?: number | null;
  recurring?: boolean;
}

/**
 * Upcoming run times of enabled automations within the horizon, sorted and without duplicates.
 * `computeNext(automation, after)` gives the run after a time (for recurring schedules).
 */
export function upcomingRuns<T extends NextRunCandidate>(
  automations: readonly T[],
  now: number,
  computeNext: (automation: T, after: number) => number | null,
  horizonMs: number = UPCOMING_RUNS_HORIZON_MS,
  max: number = UPCOMING_RUNS_MAX,
): number[] {
  const end = now + horizonMs;
  const runs = new Set<number>();
  for (const automation of automations) {
    if (!automation.enabled || automation.nextRunAt == null) continue;
    let at: number | null = automation.nextRunAt;
    for (let step = 0; at !== null && at <= end && step < max; step += 1) {
      if (at > now) runs.add(at);
      if (automation.recurring === false) break;
      let next: number | null = null;
      try {
        next = computeNext(automation, at);
      } catch {
        next = null;
      }
      at = next !== null && next > at ? next : null;
    }
  }
  return [...runs].sort((a, b) => a - b).slice(0, max);
}

/** Reports the upcoming runs through `post`, only when they changed since the last report. */
export function createUpcomingRunsReporter<T extends NextRunCandidate>(deps: {
  list: () => Promise<readonly T[]>;
  computeNext: (automation: T, after: number) => number | null;
  post: (runs: number[]) => void;
  now?: () => number;
}): () => Promise<void> {
  let last = "";
  return async () => {
    const runs = upcomingRuns(await deps.list(), (deps.now ?? Date.now)(), deps.computeNext);
    const key = runs.join(",");
    if (key === last) return;
    last = key;
    deps.post(runs);
  };
}
