/**
 * Pure display rules for questions awaiting an answer (upgrade questions).
 *
 * Extracted from workflowRunPanel.ts (to satisfy the eslint max-lines rule of 400 lines, following the same precedent as
 * WorkflowRunSidePaneSections.tsx). That file already contains four existing rule sets (budget math, cancellation availability, result determination, event
 * summary); upgrade is a new concern, so adding it there would push the file over the limit.
 */

const WAITED_MINUTE_MS = 60_000;
const WAITED_HOUR_MS = 60 * WAITED_MINUTE_MS;
const WAITED_DAY_MS = 24 * WAITED_HOUR_MS;

/**
 * This module wants the ability to declare intl without borrowing from workflowRunPanel.
 *
 * It is a structural type, not react-intl's formatMessage decision, and importing
 * one type in turn is a module that does not need to be depended on — the purpose of splitting the file is not that dependency.
 */
type FormatMessage = (descriptor: { id: string }, values?: Record<string, string>) => string;

/**
 * "The question has been waiting for a long time." — the first thing the reader sees for a question awaiting an answer.
 *
 * A pure function; `now` is injected by the caller (components feed new times at a fixed interval): while waiting for the run, **this is not exactly an event**,
 * so it cannot rely on "the next update will recalculate" — that would make a card-long, half-hour-old question always show "just now".
 *
 * Reuse the existing `sidePane.time.*` namespace (both languages already exist) rather than creating a new set of keys for the same meaning.
 *
 * Three boundaries are worth noting:
 *   - If `askedAt` is absent (old journal/event replacements lack this field) → return undefined; the entire label is not rendered,
 *     rather than showing a fallback "just now".
 *   - If the clock puts `askedAt` in the future (the CLI process sets the question time while the remote session and rendering process are on
 *     different machines) → "just now". A negative time is worse than not showing anything.
 *   - The scale stops at "days": by design, a question can wait indefinitely (no timeout), so the top end must have a representation.
 */
export function workflowRunQuestionWaitedLabel(
  askedAt: number | undefined,
  now: number,
  formatMessage: FormatMessage,
): string | undefined {
  if (askedAt === undefined || !Number.isFinite(askedAt)) return undefined;
  const elapsed = now - askedAt;
  if (elapsed < WAITED_MINUTE_MS) return formatMessage({ id: "sidePane.time.justNow" });
  if (elapsed < WAITED_HOUR_MS) {
    return formatMessage(
      { id: "sidePane.time.minutesAgo" },
      { count: String(Math.floor(elapsed / WAITED_MINUTE_MS)) },
    );
  }
  if (elapsed < WAITED_DAY_MS) {
    return formatMessage(
      { id: "sidePane.time.hoursAgo" },
      { count: String(Math.floor(elapsed / WAITED_HOUR_MS)) },
    );
  }
  return formatMessage(
    { id: "sidePane.time.daysAgo" },
    { count: String(Math.floor(elapsed / WAITED_DAY_MS)) },
  );
}
