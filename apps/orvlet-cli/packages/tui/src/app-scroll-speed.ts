// Mouse-wheel and trackpad scroll speed of the full-screen transcript (ledger row 1921,
// specs/tui-v537-cli-refresh.md). Terminals report one wheel notch as one to many events and a
// trackpad as a dense stream, so the multiplier is normalised by the time between events: an event
// that follows the previous one within a few milliseconds is a continuation of the same gesture and
// counts for less, so the distance scrolled per second does not depend on how many events the
// terminal sent. `scrollSpeed` then scales the result.
import type { ScrollAcceleration } from "@mbears/opentui-core";
import { DEFAULT_TUI_SCROLL_SPEED, TUI_SCROLL_SPEED_MAX, TUI_SCROLL_SPEED_MIN } from "@orvlet/contracts";

/** Events closer together than this are one gesture; further apart, each is a full notch. */
export const TUI_SCROLL_REFERENCE_INTERVAL_MS = 16;
const MIN_EVENT_WEIGHT = 0.25;

export function clampTuiScrollSpeed(speed: number): number {
  if (!Number.isFinite(speed)) return DEFAULT_TUI_SCROLL_SPEED;
  return Math.min(TUI_SCROLL_SPEED_MAX, Math.max(TUI_SCROLL_SPEED_MIN, speed));
}

export function createTuiScrollAcceleration(speed: number, clock: () => number = Date.now): ScrollAcceleration {
  const factor = clampTuiScrollSpeed(speed);
  let last: number | undefined;
  return {
    tick(now: number = clock()): number {
      const interval = last === undefined ? Number.POSITIVE_INFINITY : now - last;
      last = now;
      const weight = Math.min(1, Math.max(MIN_EVENT_WEIGHT, interval / TUI_SCROLL_REFERENCE_INTERVAL_MS));
      return factor * weight;
    },
    reset(): void {
      last = undefined;
    },
  };
}
