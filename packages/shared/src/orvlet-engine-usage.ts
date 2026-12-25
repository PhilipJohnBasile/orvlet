// The Orvlet Engine's usage by hour (specs/orvlet-engine.md, "Engine page", Usage): requests per hour
// over the last days in local time, counted from the `request` entries of the engine log. Pure.
import { z } from "zod";

export const ORVLET_ENGINE_USAGE_DAYS = 7;

export const orvletEngineUsageSchema = z
  .object({
    /** Oldest day first; each has 24 hourly request counts in local time. */
    days: z
      .array(
        z
          .object({
            date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
            hours: z.array(z.number().int().nonnegative()).length(24),
          })
          .strict(),
      )
      .max(31),
    total: z.number().int().nonnegative(),
    /** The oldest request time in the log (ms since the epoch); null when it holds none. */
    oldest: z.number().nullable(),
  })
  .strict();
export type OrvletEngineUsage = z.infer<typeof orvletEngineUsageSchema>;

function localDate(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The times (ms) of the `request` entries in engine log text; other lines are skipped. */
export function engineRequestTimes(text: string): number[] {
  const times: number[] = [];
  for (const line of text.split("\n")) {
    // A cheap filter first: most lines are not requests.
    if (!line.includes('"request"')) continue;
    try {
      const entry = JSON.parse(line) as { event?: unknown; time?: unknown };
      if (entry.event !== "request" || typeof entry.time !== "string") continue;
      const time = Date.parse(entry.time);
      if (Number.isFinite(time)) times.push(time);
    } catch {
      // A torn or foreign line.
    }
  }
  return times;
}

/** Requests per local hour for the last `days` days, today last. */
export function engineUsageByHour(times: readonly number[], now: Date, days = ORVLET_ENGINE_USAGE_DAYS): OrvletEngineUsage {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1));
  const rows = Array.from({ length: days }, (_, index) => {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + index);
    return { date: localDate(day), hours: Array.from({ length: 24 }, () => 0) };
  });
  const byDate = new Map(rows.map((row) => [row.date, row]));
  let total = 0;
  let oldest: number | null = null;
  for (const time of times) {
    oldest = oldest === null ? time : Math.min(oldest, time);
    const date = new Date(time);
    const row = byDate.get(localDate(date));
    if (!row || time > now.getTime()) continue;
    row.hours[date.getHours()]! += 1;
    total += 1;
  }
  return { days: rows, total, oldest };
}

/** The shade of a cell: 0 for none, else 1–4 by quartile of the busiest hour. Pure. */
export function engineUsageLevel(count: number, busiest: number): 0 | 1 | 2 | 3 | 4 {
  if (count <= 0 || busiest <= 0) return 0;
  return Math.min(4, Math.max(1, Math.ceil((count / busiest) * 4))) as 1 | 2 | 3 | 4;
}
