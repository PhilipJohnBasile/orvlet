/**
 * The "worked 1 minute 42 seconds" text (`chat.history.workedFor`) is extracted from `ConversationTurnGroup`,
 * so that the workflow card's "time" line carries the same rolling label.
 * Word for word identical: the same duration must be rendered the same way in both places.
 *
 * Rule: truncate to seconds, minimum 1 second; among days/hours/minutes/seconds, take only the non-zero parts, **at most two parts** (`1h 3m`,
 * never seconds; English units attach directly to the number, Chinese units are followed by a space.
 */
type FormatMessage = (descriptor: { id: string }) => string;

interface WorkDurationPart {
  value: number;
  /** Localized: `m` / `The point`). */
  unit: string;
}

const UNIT_IDS = {
  day: "chat.history.duration.day",
  hour: "chat.history.duration.hour",
  minute: "chat.history.duration.minute",
  second: "chat.history.duration.second",
} as const;

/** Splits into `[{value, unit}]`, separating the numbers from the units (for the large numbers on the completed card). */
export function workDurationParts(
  durationMs: number,
  formatMessage: FormatMessage,
): WorkDurationPart[] {
  const totalSeconds = Math.max(1, Math.round(durationMs / 1000));
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  const parts: WorkDurationPart[] = [];
  if (days > 0) parts.push({ value: days, unit: formatMessage({ id: UNIT_IDS.day }) });
  if (hours > 0) parts.push({ value: hours, unit: formatMessage({ id: UNIT_IDS.hour }) });
  if (minutes > 0) parts.push({ value: minutes, unit: formatMessage({ id: UNIT_IDS.minute }) });
  if (seconds > 0 || parts.length === 0) {
    parts.push({ value: seconds, unit: formatMessage({ id: UNIT_IDS.second }) });
  }
  return parts.slice(0, 2);
}

/** English units attach directly to the numbers without an extra space. */
export function workDurationUnitSeparator(_locale?: string): string {
  return "";
}
