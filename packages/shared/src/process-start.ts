// Fixed environment for reading process start times with `ps -o lstart=`. `lstart` is printed in
// the caller's locale and time zone, so a writer and a checker running with different TZ or LC_*
// would read different values for the same process. Every reader uses this one environment.

/** The full fixed environment for `ps` start-time reads. */
export const PS_START_TIME_ENV: Readonly<NodeJS.ProcessEnv> = Object.freeze({
  PATH: "/bin:/usr/bin",
  LC_ALL: "C",
  LANG: "C",
  TZ: "UTC0",
});

/** A copy of {@link PS_START_TIME_ENV} for `execFile` options. */
export function psStartTimeEnv(): NodeJS.ProcessEnv {
  return { ...PS_START_TIME_ENV };
}

/**
 * Parse one `lstart` value printed under {@link PS_START_TIME_ENV} (C locale, UTC) into wall-clock
 * milliseconds. The value carries no zone, so UTC is stated explicitly instead of letting
 * `Date.parse` use this process's local time zone.
 */
export function parsePsStartTimeUtc(value: string): number | null {
  const text = value.trim().replace(/\s+/gu, " ");
  if (!text) return null;
  const parsed = Date.parse(`${text} UTC`);
  return Number.isFinite(parsed) ? parsed : null;
}
