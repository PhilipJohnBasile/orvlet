type FormatMessage = (descriptor: { id: string }) => string;

/**
 * Compact minute-resolution duration for usage summaries: `2m`, `1h 5m`, `3d 2h 10m`.
 * Units attach directly to the number, matching the other compact durations (`Worked for 2m 34s`).
 */
export function formatAppUsageDuration(durationMs: number, formatMessage: FormatMessage): string {
  const totalMinutes = Math.max(0, Math.floor(durationMs / 60_000));
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}${formatMessage({ id: "settings.usage.duration.day" })}`);
  if (hours > 0) parts.push(`${hours}${formatMessage({ id: "settings.usage.duration.hour" })}`);
  if (minutes > 0 || parts.length === 0) {
    parts.push(`${minutes}${formatMessage({ id: "settings.usage.duration.minute" })}`);
  }
  return parts.join(" ");
}
