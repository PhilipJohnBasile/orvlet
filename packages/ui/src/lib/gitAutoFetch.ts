// Background Git fetch (specs/git-auto-fetch.md): the pure scheduling rules. One fetch at a time, only while the
// window is visible, never faster than the chosen interval, and a failure waits for the next interval (no retry).
import { normalizeGitAutoFetchMinutes } from "@orvlet/shared";

export function gitAutoFetchIntervalMs(minutes: unknown): number | null {
  const normalized = normalizeGitAutoFetchMinutes(minutes);
  return normalized === 0 ? null : normalized * 60_000;
}

/** Whether a tick may start a fetch now. */
export function shouldStartGitAutoFetch(input: { enabled: boolean; visible: boolean; inFlight: boolean; lastStartedAt: number | null; now: number; intervalMs: number }): boolean {
  if (!input.enabled || !input.visible || input.inFlight) return false;
  return input.lastStartedAt === null || input.now - input.lastStartedAt >= input.intervalMs;
}
