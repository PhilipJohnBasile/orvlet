// Idle-time tasks (specs/idle-time-tasks.md): one-shot automations that start only when this Mac has
// spare capacity. The conditions are runtime-validated wherever they are stored or read, and the
// admission decision is a pure function of the conditions, Main's local signals and the time.
import { z } from "zod";

export const IDLE_TASK_MAX_IDLE_MINUTES = 240;
export const IDLE_TASK_DEFAULT_IDLE_MINUTES = 10;
/** A waiting idle-time task is checked again after this long (or at the start of its allowed hours). */
export const IDLE_TASK_RECHECK_MS = 60_000;
/** Idle-time tasks run only in these modes: nothing is approved on the user's behalf. */
export const IDLE_TASK_MODES = ["plan", "build"] as const;
export type IdleTaskMode = (typeof IDLE_TASK_MODES)[number];
export const IDLE_TASK_DEFAULT_MODE: IdleTaskMode = "build";

const minuteOfDaySchema = z.number().int().min(0).max(1439);

export const idleTaskConditionsSchema = z
  .object({
    /** Minutes without keyboard or mouse input; 0 means do not wait for input. */
    idleMinutes: z.number().int().min(0).max(IDLE_TASK_MAX_IDLE_MINUTES),
    /** Wait while this Mac runs on battery. */
    requireAcPower: z.boolean(),
    /** Local minutes of the day; may wrap midnight; start and end differ. */
    allowedHours: z
      .object({ startMinute: minuteOfDaySchema, endMinute: minuteOfDaySchema })
      .strict()
      .refine((hours) => hours.startMinute !== hours.endMinute, "The allowed hours must not start and end at the same time.")
      .optional(),
    /** Stop a run still going when the allowed hours end (only with allowedHours). */
    stopAtWindowEnd: z.boolean().optional(),
  })
  .strict()
  .refine((conditions) => !conditions.stopAtWindowEnd || conditions.allowedHours !== undefined, "Stopping at the end of the allowed hours needs allowed hours.");
export type IdleTaskConditions = z.infer<typeof idleTaskConditionsSchema>;

export const IDLE_TASK_THERMAL_STATES = ["unknown", "nominal", "fair", "serious", "critical"] as const;
export type IdleTaskThermalState = (typeof IDLE_TASK_THERMAL_STATES)[number];

/** Main's local signals at dispatch (powerMonitor; nothing is sent anywhere). */
export interface IdleTaskSignals {
  /** Seconds since the last keyboard or mouse input on this Mac. */
  idleSeconds: number;
  /** Tasks with a running turn in all windows. */
  runningTaskCount: number;
  /** Absent: the platform did not report it (treated as not on battery). */
  onBatteryPower?: boolean;
  /** Absent or unknown: the platform did not report it (treated as not hot). */
  thermalState?: IdleTaskThermalState;
  /** macOS Low Power Mode (background activity profile, specs/background-activity.md); absent when unknown. */
  lowPowerMode?: boolean;
  /** The screen is locked (specs/background-activity.md); absent when unknown. */
  screenLocked?: boolean;
}

export const idleTaskSignalsSchema = z
  .object({
    idleSeconds: z.number().nonnegative(),
    runningTaskCount: z.number().int().nonnegative(),
    onBatteryPower: z.boolean().optional(),
    thermalState: z.enum(IDLE_TASK_THERMAL_STATES).optional(),
    lowPowerMode: z.boolean().optional(),
    screenLocked: z.boolean().optional(),
  })
  .strict();

/** The stored conditions, "unreadable" for a damaged value (never run), or undefined when absent. */
export function parseIdleTaskConditions(raw: string | null | undefined): IdleTaskConditions | "unreadable" | undefined {
  if (!raw) return undefined;
  try {
    const parsed = idleTaskConditionsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : "unreadable";
  } catch {
    return "unreadable";
  }
}

export function isIdleTaskMode(mode: unknown): mode is IdleTaskMode {
  return typeof mode === "string" && (IDLE_TASK_MODES as readonly string[]).includes(mode);
}

/** The mode an idle-time run is sent with: Plan or Ask before changes, never anything that auto-approves. */
export function idleTaskDispatchMode(mode: string | undefined): IdleTaskMode {
  return isIdleTaskMode(mode) ? mode : IDLE_TASK_DEFAULT_MODE;
}

export const IDLE_TASK_SIGNALS_MISSING_REASON = "Waiting: Orvlet could not read this Mac's activity.";
export const IDLE_TASK_UNREADABLE_REASON = "Waiting: this task's conditions could not be read. Remove it and add it again.";
export const IDLE_TASK_RUNNING_REASON = "Waiting while another task is running.";
export const IDLE_TASK_BATTERY_REASON = "Waiting for power: this Mac is on battery.";
export const IDLE_TASK_THERMAL_REASON = "Waiting: this Mac is running hot.";
export const IDLE_TASK_EARLIER_TASK_REASON = "Waiting for an earlier idle-time task to start.";

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

export function formatMinuteOfDay(minute: number): string {
  return `${pad(Math.floor(minute / 60))}:${pad(minute % 60)}`;
}

function minuteOfDay(now: Date): number {
  return now.getHours() * 60 + now.getMinutes();
}

/** Whether `now` (local time) is inside the allowed hours; always true without them. */
export function isInsideAllowedHours(conditions: Pick<IdleTaskConditions, "allowedHours">, now: Date): boolean {
  const hours = conditions.allowedHours;
  if (!hours) return true;
  const minute = minuteOfDay(now);
  return hours.startMinute < hours.endMinute
    ? minute >= hours.startMinute && minute < hours.endMinute
    : minute >= hours.startMinute || minute < hours.endMinute;
}

/** The next local time (ms) at or after `now` whose minute of the day is `target`. */
function nextLocalMinute(now: Date, target: number): number {
  const candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), Math.floor(target / 60), target % 60, 0, 0);
  if (candidate.getTime() <= now.getTime()) candidate.setDate(candidate.getDate() + 1);
  return candidate.getTime();
}

/** When the current allowed hours end (for "stop at the end"), or null when outside them or unset. */
export function idleTaskWindowEndAt(conditions: Pick<IdleTaskConditions, "allowedHours">, now: Date): number | null {
  if (!conditions.allowedHours || !isInsideAllowedHours(conditions, now)) return null;
  return nextLocalMinute(now, conditions.allowedHours.endMinute);
}

export function idleTaskAllowedHoursReason(hours: NonNullable<IdleTaskConditions["allowedHours"]>): string {
  return `Waiting for the allowed hours (${formatMinuteOfDay(hours.startMinute)}–${formatMinuteOfDay(hours.endMinute)}).`;
}

export function idleTaskIdleReason(idleMinutes: number): string {
  return `Waiting until this Mac has been idle for ${idleMinutes} minute${idleMinutes === 1 ? "" : "s"}.`;
}

/**
 * Why an idle-time task must wait now, or null when it may start (specs/idle-time-tasks.md). Fails
 * closed: missing signals or unreadable conditions always wait.
 */
export function idleTaskWaitReason(
  conditions: IdleTaskConditions | "unreadable",
  signals: IdleTaskSignals | undefined,
  now: Date,
): string | null {
  if (conditions === "unreadable") return IDLE_TASK_UNREADABLE_REASON;
  if (!signals) return IDLE_TASK_SIGNALS_MISSING_REASON;
  if (conditions.allowedHours && !isInsideAllowedHours(conditions, now)) {
    return idleTaskAllowedHoursReason(conditions.allowedHours);
  }
  if (signals.runningTaskCount > 0) return IDLE_TASK_RUNNING_REASON;
  if (conditions.requireAcPower && signals.onBatteryPower === true) return IDLE_TASK_BATTERY_REASON;
  if (signals.thermalState === "serious" || signals.thermalState === "critical") return IDLE_TASK_THERMAL_REASON;
  if (conditions.idleMinutes > 0 && signals.idleSeconds < conditions.idleMinutes * 60) {
    return idleTaskIdleReason(conditions.idleMinutes);
  }
  return null;
}

/** When a waiting task is checked again: one minute later, or the start of its allowed hours if later. */
export function idleTaskRecheckAt(conditions: IdleTaskConditions | "unreadable", now: Date): number {
  const soon = now.getTime() + IDLE_TASK_RECHECK_MS;
  if (conditions === "unreadable" || !conditions.allowedHours || isInsideAllowedHours(conditions, now)) return soon;
  return Math.max(soon, nextLocalMinute(now, conditions.allowedHours.startMinute));
}

export type IdleTaskQueueStatus = "queued" | "waiting" | "running" | "completed" | "failed" | "stopped" | "cancelled";

/** The queue state of one idle-time task from its automation row and its latest run. */
export function idleTaskQueueStatus(
  automation: {
    enabled: boolean;
    lifecycleStatus: "active" | "completed" | "failed" | "paused";
    idleWaitReason?: string;
  },
  latestRun?: {
    dispatchStatus: "claimed" | "dispatched" | "failed_to_dispatch" | "skipped";
    outcome?: "running" | "succeeded" | "failed" | "stopped";
  },
): IdleTaskQueueStatus {
  if (latestRun) {
    if (latestRun.outcome === "succeeded") return "completed";
    if (latestRun.outcome === "failed" || latestRun.dispatchStatus === "failed_to_dispatch") return "failed";
    if (latestRun.outcome === "stopped") return "stopped";
    if (latestRun.outcome === "running" || latestRun.dispatchStatus === "dispatched" || latestRun.dispatchStatus === "claimed") {
      return "running";
    }
  }
  if (automation.lifecycleStatus === "failed") return "failed";
  if (automation.lifecycleStatus === "completed") return "completed";
  if (!automation.enabled || automation.lifecycleStatus === "paused") return "cancelled";
  return automation.idleWaitReason ? "waiting" : "queued";
}

export const IDLE_TASK_STATUS_LABELS: Record<IdleTaskQueueStatus, string> = {
  queued: "Queued",
  waiting: "Waiting",
  running: "Running",
  completed: "Completed",
  failed: "Failed",
  stopped: "Stopped",
  cancelled: "Cancelled",
};

/** Queue positions (1-based, submission order) of the tasks that have not started. */
export function idleTaskQueuePositions(
  entries: ReadonlyArray<{ automationId: string; createdAt: number; status: IdleTaskQueueStatus }>,
): Map<string, number> {
  const pending = entries
    .filter((entry) => entry.status === "queued" || entry.status === "waiting")
    .sort((a, b) => a.createdAt - b.createdAt || a.automationId.localeCompare(b.automationId));
  return new Map(pending.map((entry, index) => [entry.automationId, index + 1]));
}
