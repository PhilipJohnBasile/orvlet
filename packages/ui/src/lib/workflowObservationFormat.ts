/**
 * Format for observing the number of workflow tool cards and time (shared by GetWorkflowRun and ListWorkflowRuns).
 * Functional, with no i18n dependency: numbers and time use the Intl default locale; the document has no message table.
 */

export function formatWorkflowTokenCount(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  if (Math.abs(value) < 1_000) return String(Math.round(value));
  if (Math.abs(value) < 1_000_000) {
    return `${trimTrailingZero((value / 1_000).toFixed(1))}k`;
  }
  return `${trimTrailingZero((value / 1_000_000).toFixed(1))}M`;
}

function trimTrailingZero(value: string): string {
  return value.endsWith(".0") ? value.slice(0, -2) : value;
}

const SHORT_TIMESTAMP_FORMAT = new Intl.DateTimeFormat(undefined, {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

/** Short-time tabs in the list line: only months are kept in the list + The time. */
export function formatWorkflowTimestamp(epochMs: number): string {
  if (!Number.isFinite(epochMs)) return String(epochMs);
  return SHORT_TIMESTAMP_FORMAT.format(new Date(epochMs));
}

const DURATION_MS = {
  second: 1_000,
  minute: 60_000,
  hour: 3_600_000,
  day: 86_400_000,
} as const;

function padTwo(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * `40s` / `5m 10s` / `2h 15m` / `3d 2h`: It is written in each period of time and age.
 *
 * intentionally and GetWorkflowRun The model `formatWorkflowRunDuration`
 * (apps/orvlet-cli/packages/core/src/tool/handlers/workflow-run-introspection.ts)The same amount:
 * The same number of the same short picture, the model read and the picture on the card cannot look different.
 */
export function formatWorkflowDuration(ms: number): string {
  const total = Number.isFinite(ms) && ms > 0 ? ms : 0;
  if (total < DURATION_MS.minute) return `${Math.floor(total / DURATION_MS.second)}s`;
  if (total < DURATION_MS.hour) {
    const minutes = Math.floor(total / DURATION_MS.minute);
    return `${minutes}m ${padTwo(Math.floor((total % DURATION_MS.minute) / DURATION_MS.second))}s`;
  }
  if (total < DURATION_MS.day) {
    const hours = Math.floor(total / DURATION_MS.hour);
    return `${hours}h ${padTwo(Math.floor((total % DURATION_MS.hour) / DURATION_MS.minute))}m`;
  }
  const days = Math.floor(total / DURATION_MS.day);
  return `${days}d ${Math.floor((total % DURATION_MS.day) / DURATION_MS.hour)}h`;
}

/**
 * "How long ago (in the text) message and to complain).
 *
 * The point is the moment `generatedAt`, **not** `Date.now()`: One three days ago transcript When opened again,
 * The age on the card should still be that age, otherwise the same card is flowing every time it is rendered
 * `undefined` — read the whole of this age, no need 0, I don't know if
 * I'm the one who's going to do it, or "unknown" instead.
 */
export function formatWorkflowAge(
  generatedAt: number | undefined,
  at: number | undefined,
): string | undefined {
  if (generatedAt === undefined || at === undefined) return undefined;
  if (!Number.isFinite(generatedAt) || !Number.isFinite(at)) return undefined;
  return formatWorkflowDuration(generatedAt - at);
}
