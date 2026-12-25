// One id per application launch (specs/session-auto-reconnect.md, row 3134). Main creates it, every
// Local Host and agent receives it. It only tells a reconnect inside a running application from a
// full application restart; it is not an identity and grants nothing.

export const ORVLET_APPLICATION_RUN_ID_ENV = "ORVLET_APPLICATION_RUN_ID";

const APPLICATION_RUN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** The run id, or undefined for anything else: callers treat that as "no run known" and hold. */
export function parseApplicationRunId(value: unknown): string | undefined {
  return typeof value === "string" && APPLICATION_RUN_ID_PATTERN.test(value) ? value.toLowerCase() : undefined;
}
