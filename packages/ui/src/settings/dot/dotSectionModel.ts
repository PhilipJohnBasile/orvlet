// Pure presentation helpers of Settings → Bot (specs/dots.md).
import {
  DOT_ABOUT_MAX_LENGTH,
  DOT_GOALS_MAX,
  DOT_GOALS_TOTAL_MAX_LENGTH,
  goalsLength,
  type DotActivityEntry,
  type DotView,
} from "@orvlet/shared";

export const DOT_RESEARCH_INTERVAL_CHOICES: ReadonlyArray<{ hours: number; label: string }> = [
  { hours: 1, label: "Every hour" },
  { hours: 3, label: "Every 3 hours" },
  { hours: 6, label: "Every 6 hours" },
  { hours: 12, label: "Every 12 hours" },
  { hours: 24, label: "Once a day" },
  { hours: 72, label: "Every 3 days" },
  { hours: 168, label: "Once a week" },
];

export function intervalChoices(current: number): ReadonlyArray<{ hours: number; label: string }> {
  return DOT_RESEARCH_INTERVAL_CHOICES.some((choice) => choice.hours === current)
    ? DOT_RESEARCH_INTERVAL_CHOICES
    : [...DOT_RESEARCH_INTERVAL_CHOICES, { hours: current, label: `Every ${current} hours` }].sort((a, b) => a.hours - b.hours);
}

/**
 * One goal per line; blank lines are dropped. `remaining` is the characters left of the goals'
 * shared limit (negative when over); `error` is set when there are too many or they are too long.
 */
export function parseGoalsText(text: string): { goals: string[]; remaining: number; error?: string } {
  const goals = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const remaining = DOT_GOALS_TOTAL_MAX_LENGTH - goalsLength(goals);
  if (goals.length > DOT_GOALS_MAX) return { goals, remaining, error: `Keep at most ${DOT_GOALS_MAX} goals, one per line.` };
  if (remaining < 0) return { goals, remaining, error: `Goals are ${-remaining} characters over the limit of ${DOT_GOALS_TOTAL_MAX_LENGTH}.` };
  return { goals, remaining };
}

/** "N characters left" for a limited field. */
export function charactersLeft(remaining: number): string {
  return remaining < 0 ? `${-remaining} characters over the limit` : `${remaining} characters left`;
}

export function aboutRemaining(text: string): number {
  return DOT_ABOUT_MAX_LENGTH - text.trim().length;
}

export type DotStatusKind = "not-set-up" | "off" | "paused" | "research-off" | "researching" | "on";

/** The one-line status of the bot at the top of the section. */
export function describeDotStatus(view: DotView | null): { kind: DotStatusKind; text: string } {
  const settings = view?.settings;
  if (!settings) return { kind: "not-set-up", text: "Not set up. Name your bot and give it your goals to start." };
  if (!settings.enabled) return { kind: "off", text: `${settings.name} is off.` };
  if (settings.paused) return { kind: "paused", text: `${settings.name} is paused. Research runs are held.` };
  if (!settings.research.enabled) return { kind: "research-off", text: `${settings.name} is on. Proactive research is off.` };
  if (view?.research.missing) {
    return { kind: "research-off", text: "The research automation was deleted. Turn research off and on again to recreate it." };
  }
  return view?.research.scheduled
    ? { kind: "researching", text: `${settings.name} is on and researches in the background.` }
    : { kind: "on", text: `${settings.name} is on.` };
}

export function isRunInProgress(entry: DotActivityEntry): boolean {
  return entry.outcome === "running" || (!entry.outcome && (entry.dispatchStatus === "claimed" || entry.dispatchStatus === "dispatched"));
}

/** The status word of one research run in Activity. */
export function describeRunStatus(entry: DotActivityEntry): string {
  if (entry.dispatchStatus === "skipped") return "Missed";
  if (entry.dispatchStatus === "failed_to_dispatch") return "Could not start";
  switch (entry.outcome) {
    case "succeeded":
      return "Finished";
    case "failed":
      return "Failed";
    case "stopped":
      return "Stopped";
    case "running":
      return "Running";
    default:
      return entry.dispatchStatus === "claimed" ? "Starting" : "Running";
  }
}

export function describeRunTrigger(entry: DotActivityEntry): string {
  return entry.trigger === "manual" ? "Run now" : "Scheduled";
}
