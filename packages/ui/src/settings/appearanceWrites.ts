// Settings → Appearance write path (council round 2, product break 3 / row 3150): every Appearance control writes the whole
// `appearancePreferences` object. A control built its next value from the `preferences` prop of its last render, and that
// prop only catches up after the previous write and a settings refresh, so two changes inside that window (prompt font, then
// terminal font, then smoothing) each started from the same stale base and the later write erased the earlier one.
// This module keeps the newest value written until the queue drains, merges each patch onto it, and sends the writes in order.
import {
  normalizeAppearancePreferences,
  stripThemeNotices,
  type AppearancePreferences,
} from "@orvlet/shared/appearance-preferences";

export interface AppearanceWriteHooks {
  /** Applies the value on this device right away (local storage and the root attributes). */
  apply: (stored: AppearancePreferences) => void;
  /** Persists the value through the settings service. */
  persist: (stored: AppearancePreferences) => Promise<unknown>;
  onError: (error: unknown) => void;
}

let newest: AppearancePreferences | null = null;
let pending = 0;
let queue: Promise<void> = Promise.resolve();

/** The base a patch is merged onto: the newest write still in flight, else what the page last rendered. */
export function appearanceWriteBase(current: AppearancePreferences): AppearancePreferences {
  return pending > 0 && newest ? newest : current;
}

/** Merges `patch` onto the newest known preferences, applies it, and queues the save after the writes already queued. */
export function writeAppearancePatch(
  current: AppearancePreferences,
  patch: Partial<AppearancePreferences>,
  hooks: AppearanceWriteHooks,
): Promise<void> {
  const stored = stripThemeNotices(normalizeAppearancePreferences({ ...appearanceWriteBase(current), ...patch }));
  newest = stored;
  pending += 1;
  hooks.apply(stored);
  queue = queue
    .then(() => hooks.persist(stored))
    .then(
      () => undefined,
      (error: unknown) => hooks.onError(error),
    )
    .finally(() => {
      pending -= 1;
      if (pending === 0) newest = null;
    });
  return queue;
}

/** Test hook: forgets queued state. */
export function resetAppearanceWritesForTest(): void {
  newest = null;
  pending = 0;
  queue = Promise.resolve();
}
