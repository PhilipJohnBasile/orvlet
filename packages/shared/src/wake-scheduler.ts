/**
 * Waking the Mac for scheduled tasks (specs/scheduled-tasks.md, "Waking the Mac"): the state
 * Settings shows. Pure.
 */
export interface WakeSchedulerState {
  supported: boolean;
  /** Upcoming scheduled runs in the next 48 hours (epoch ms), as the scheduler last reported them. */
  upcomingRuns: number[];
  /** Future wakes Orvlet set with pmset (epoch ms). */
  scheduledWakes: number[];
  problem?: string;
}

/** The sentence Settings shows under the row. Pure. */
export function describeWakeSchedulerState(state: WakeSchedulerState, format: (timestamp: number) => string): string {
  if (!state.supported) return "Waking is available on macOS only.";
  const parts: string[] = [];
  parts.push(
    state.upcomingRuns.length === 0
      ? "No scheduled run in the next 48 hours."
      : `${state.upcomingRuns.length} scheduled run${state.upcomingRuns.length === 1 ? "" : "s"} in the next 48 hours, first ${format(state.upcomingRuns[0]!)}.`,
  );
  parts.push(
    state.scheduledWakes.length === 0
      ? "No wake set. Schedule wakes asks for your administrator password once and wakes this Mac a minute before each of them."
      : `This Mac wakes ${state.scheduledWakes.length} time${state.scheduledWakes.length === 1 ? "" : "s"}, next ${format(state.scheduledWakes[0]!)}. Runs added later need another click.`,
  );
  if (state.problem) parts.push(state.problem);
  return parts.join(" ");
}
