/**
 * Model library → Engine → Usage (specs/orvlet-engine.md, "Engine page"): the engine's requests per
 * hour over the last 7 days in local time, counted by Main from the engine log. Pure presentation.
 */
import type { OrvletEngineUsage } from "@orvlet/shared/orvlet-engine-usage";
import { engineUsageLevel } from "@orvlet/shared/orvlet-engine-usage";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";

const LEVEL_FILL = ["bg-surface", "bg-primary/20", "bg-primary/40", "bg-primary/60", "bg-primary/90"] as const;
const HOUR_LABELS = [0, 6, 12, 18];

function dayLabel(date: string): string {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(year ?? 1970, (month ?? 1) - 1, day ?? 1).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

function hourLabel(hour: number): string {
  return `${String(hour).padStart(2, "0")}:00`;
}

/** A plain-text summary of the grid for screen readers. Pure. */
export function engineUsageSummary(usage: OrvletEngineUsage): string {
  if (usage.total === 0) return "No requests in the last 7 days.";
  let busiest = { date: "", hour: 0, count: 0 };
  for (const day of usage.days) {
    day.hours.forEach((count, hour) => {
      if (count > busiest.count) busiest = { date: day.date, hour, count };
    });
  }
  const perDay = usage.days.map((day) => `${dayLabel(day.date)}: ${day.hours.reduce((sum, count) => sum + count, 0)}`).join("; ");
  return `${usage.total} requests in the last 7 days. Busiest hour: ${dayLabel(busiest.date)} ${hourLabel(busiest.hour)} with ${busiest.count}. Per day: ${perDay}.`;
}

export function EngineUsageCard({ usage }: { usage: OrvletEngineUsage }) {
  const busiest = Math.max(0, ...usage.days.flatMap((day) => day.hours));
  const summary = engineUsageSummary(usage);
  return (
    <SettingsGroupCard>
      <div className="space-y-2 px-4 py-3" data-testid="engine-monitor-usage">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <span className="text-ui-base font-medium text-foreground">Usage</span>
          <span className="text-ui-sm text-foreground-subtle">
            {usage.total === 1 ? "1 request" : `${usage.total} requests`} in the last 7 days, by hour
          </span>
        </div>
        <div role="img" aria-label={summary} className="overflow-x-auto">
          <div className="grid min-w-[36rem] grid-cols-[6.5rem_repeat(24,minmax(0,1fr))] gap-0.5 text-ui-xs text-foreground-subtle">
            <span />
            {Array.from({ length: 24 }, (_, hour) => (
              <span key={hour} className="text-center">
                {HOUR_LABELS.includes(hour) ? String(hour).padStart(2, "0") : ""}
              </span>
            ))}
            {usage.days.map((day) => (
              <div key={day.date} className="contents" data-testid="engine-usage-day">
                <span className="truncate pr-2">{dayLabel(day.date)}</span>
                {day.hours.map((count, hour) => (
                  <span
                    key={hour}
                    className={`h-3 rounded-sm ${LEVEL_FILL[engineUsageLevel(count, busiest)]}`}
                    title={`${dayLabel(day.date)} ${hourLabel(hour)}: ${count === 1 ? "1 request" : `${count} requests`}`}
                  />
                ))}
              </div>
            ))}
          </div>
        </div>
        <p className="text-ui-xs text-foreground-subtle">
          Counted from the engine log on this Mac (at most 3 MB, so a busy engine&apos;s history may be shorter)
          {usage.oldest !== null ? `; the log reaches back to ${new Date(usage.oldest).toLocaleString()}` : ""}.
        </p>
      </div>
    </SettingsGroupCard>
  );
}
