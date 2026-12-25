// Scheduled routines of `orvlet serve` (specs/headless-server.md, "Routines"). Each routine starts a
// run through the run manager with its own in-memory `routine:<name>` device; it never overlaps
// itself and never catches up on times missed while the server was not running.
import type { ServeAuthenticator } from "./auth.js";
import type { RoutineConfig } from "./config-files.js";
import type { ServeRunManager } from "./run-manager.js";

type Field = { min: number; max: number };
const FIELDS: Field[] = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  { min: 1, max: 12 },
  { min: 0, max: 7 },
];

function parseField(text: string, field: Field): Set<number> {
  const values = new Set<number>();
  for (const part of text.split(",")) {
    const [rangeText, stepText] = part.split("/") as [string, string | undefined];
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error(`Invalid step in "${part}".`);
    let low = field.min;
    let high = field.max;
    if (rangeText !== "*") {
      const [a, b] = rangeText.split("-");
      low = Number(a);
      high = b === undefined ? (stepText === undefined ? low : field.max) : Number(b);
    }
    if (!Number.isInteger(low) || !Number.isInteger(high) || low < field.min || high > field.max || low > high)
      throw new Error(`"${part}" is out of range ${field.min}-${field.max}.`);
    for (let value = low; value <= high; value += step) values.add(value);
  }
  return values;
}

export interface CronMatcher {
  matches(date: Date): boolean;
}

/** A 5-field cron expression (minute hour day month weekday, local time; 0 and 7 are Sunday). */
export function parseCron(expression: string): CronMatcher {
  const parts = expression.trim().split(/\s+/u);
  if (parts.length !== 5) throw new Error("A cron expression has five fields: minute hour day month weekday.");
  const [minutes, hours, days, months, weekdays] = parts.map((part, index) => parseField(part, FIELDS[index]!)) as [
    Set<number>,
    Set<number>,
    Set<number>,
    Set<number>,
    Set<number>,
  ];
  if (weekdays.has(7)) weekdays.add(0);
  const dayRestricted = parts[2] !== "*";
  const weekdayRestricted = parts[4] !== "*";
  return {
    matches(date) {
      if (!minutes.has(date.getMinutes()) || !hours.has(date.getHours()) || !months.has(date.getMonth() + 1)) return false;
      const dayOk = days.has(date.getDate());
      const weekdayOk = weekdays.has(date.getDay());
      // Standard cron: when both day fields are restricted, either one may match.
      if (dayRestricted && weekdayRestricted) return dayOk || weekdayOk;
      return dayOk && weekdayOk;
    },
  };
}

export class RoutineScheduler {
  private timer: NodeJS.Timeout | undefined;
  private readonly entries: Array<{ config: RoutineConfig; cron?: CronMatcher; nextAt?: number; deviceId: string; lastMinute?: number }> = [];

  constructor(
    routines: readonly RoutineConfig[],
    private readonly deps: { auth: ServeAuthenticator; runs: ServeRunManager; log: (line: string) => void; now?: () => number },
  ) {
    for (const config of routines) {
      if (this.entries.some((entry) => entry.config.name === config.name)) throw new Error(`Two routines are named ${config.name}.`);
      const cron = "cron" in config.schedule ? parseCron(config.schedule.cron) : undefined;
      const device = deps.auth.addEphemeralDevice(`routine:${config.name}`, "start");
      const now = this.now();
      this.entries.push({
        config,
        ...(cron ? { cron } : { nextAt: now + ("everyMinutes" in config.schedule ? config.schedule.everyMinutes : 1) * 60_000 }),
        deviceId: device.deviceId,
      });
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  start(intervalMs = 1_000): void {
    if (this.entries.length === 0) return;
    this.timer = setInterval(() => void this.tick(), intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    for (const entry of this.entries) this.deps.auth.removeEphemeralDevice(entry.deviceId);
  }

  /** Starts every routine that is due now. */
  async tick(): Promise<void> {
    const now = this.now();
    for (const entry of this.entries) {
      let due = false;
      if (entry.cron) {
        const minute = Math.floor(now / 60_000);
        if (entry.lastMinute !== minute && entry.cron.matches(new Date(now))) {
          entry.lastMinute = minute;
          due = true;
        }
      } else if (entry.nextAt !== undefined && now >= entry.nextAt) {
        const every = "everyMinutes" in entry.config.schedule ? entry.config.schedule.everyMinutes : 1;
        entry.nextAt = now + every * 60_000;
        due = true;
      }
      if (!due) continue;
      if (this.deps.runs.ownerBusy(entry.deviceId)) {
        this.deps.log(`Routine ${entry.config.name} skipped: its previous run is still running.`);
        continue;
      }
      try {
        const run = await this.deps.runs.start(
          {
            agentId: entry.config.agent,
            prompt: entry.config.prompt,
            cwd: entry.config.cwd,
            mode: entry.config.mode,
            ...(entry.config.environment ? { environment: entry.config.environment } : {}),
          },
          { deviceId: entry.deviceId, name: `routine:${entry.config.name}` },
        );
        this.deps.log(`Routine ${entry.config.name} started run ${run.id}.`);
      } catch (error) {
        this.deps.log(`Routine ${entry.config.name} could not start: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}
